import type { Metrics } from "../metrics.js";
import type pg from "pg";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { z } from "zod";
import { fetch, type Dispatcher, type Response } from "undici";
import {
  checkUrl,
  createGuardedAgent,
  egressPolicyFromEnv,
  type EgressPolicy,
  type Resolver,
} from "../security/ssrf.js";
import { MAX_LIVE_SECRETS } from "../security/secrets.js";
import { secretCipherFromEnv, type SecretCipher } from "../security/encryption.js";
import { backoffDelayMs, parseRetryAfterMs } from "./backoff.js";
import { signatureHeader } from "../security/signing.js";
import { renderDiscordMessage } from "../integrations/discord.js";

const ConfigSchema = z
  .object({
    concurrency: z.coerce.number().int().positive().default(10),
    // Most deliveries one endpoint may have in flight at once, counted across
    // all workers (exact with one worker, approximate with several; see
    // claim()). Without it, one endpoint with a big backlog of slow or
    // hanging requests takes every slot and healthy endpoints wait behind it.
    // A cap at or above `concurrency` turns it off.
    endpointConcurrency: z.coerce.number().int().positive().default(3),
    leaseMs: z.coerce.number().int().positive().default(60_000),
    requestTimeoutMs: z.coerce.number().int().positive().default(10_000),
    maxAttempts: z.coerce.number().int().positive().default(15),
    backoffBaseMs: z.coerce.number().int().positive().default(30_000),
    backoffCapMs: z.coerce.number().int().positive().default(3_600_000),
    // Longest the worker sleeps with nothing due. Each wake-up is a query, so
    // on a scale-to-zero database this must stay above its idle timeout
    // (5 min on Neon) or the database never sleeps.
    maxIdleMs: z.coerce.number().int().positive().default(600_000),
  })
  // The lease must outlast the request, or a slow but healthy request gets
  // claimed by a second worker while the first is still waiting on it.
  .refine((c) => c.leaseMs >= 2 * c.requestTimeoutMs, {
    message: "leaseMs must be at least 2x requestTimeoutMs",
  });

export type WorkerConfig = z.infer<typeof ConfigSchema>;

export function workerConfig(
  overrides: Partial<Record<keyof WorkerConfig, unknown>> = {}
): WorkerConfig {
  return ConfigSchema.parse(overrides);
}

export function workerConfigFromEnv(env = process.env): WorkerConfig {
  return workerConfig({
    concurrency: env.WORKER_CONCURRENCY,
    endpointConcurrency: env.WORKER_ENDPOINT_CONCURRENCY,
    leaseMs: env.WORKER_LEASE_MS,
    requestTimeoutMs: env.WORKER_REQUEST_TIMEOUT_MS,
    maxAttempts: env.WORKER_MAX_ATTEMPTS,
    backoffBaseMs: env.WORKER_BACKOFF_BASE_MS,
    backoffCapMs: env.WORKER_BACKOFF_CAP_MS,
    maxIdleMs: env.WORKER_MAX_IDLE_MS,
  });
}

// For a worker in the same process as the API, where every path that creates
// or replays deliveries calls wake(). The idle check is then only a safety
// net, so it runs hourly: Neon stays awake for 5+ minutes after each query,
// and checking every 10 minutes used most of its free 100 CU-hours a month.
// A standalone worker keeps the shorter default, since nothing wakes it.
export function inProcessWorkerConfigFromEnv(env = process.env): WorkerConfig {
  return workerConfigFromEnv({ ...env, WORKER_MAX_IDLE_MS: env.WORKER_MAX_IDLE_MS ?? "3600000" });
}

type Logger = (
  level: "info" | "warn" | "error",
  msg: string,
  fields?: Record<string, unknown>
) => void;

const jsonLogger: Logger = (level, msg, fields) =>
  console.log(JSON.stringify({ level, time: new Date().toISOString(), msg, ...fields }));

interface Job {
  id: string;
  claim_token: string;
  attempt: number;
  event_id: string;
  event_type: string;
  payload: unknown;
  event_created_at: Date;
  url: string;
  endpoint_id: string;
  format: "standard" | "discord";
  // The endpoint's retry policy, already merged with the worker defaults
  // (max_attempts) or null for "use the default" (backoff_base_ms).
  max_attempts: number;
  backoff_base_ms: number | null;
  // Still encrypted; decrypted in send(), so a key problem fails one attempt
  // with a recorded error instead of the whole batch.
  secrets: { encrypted: string; key_version: number }[];
}

interface SendResult {
  ok: boolean;
  statusCode: number | null;
  error: string | null;
  snippet: string | null;
  retryAfterMs: number | null;
  durationMs: number;
}

const SNIPPET_BYTES = 1024;

// Deliveries to endpoint `ep` that a worker holds right now: claimed, result
// not written, lease still live. A row whose worker crashed drops out when
// its lease expires, so a crash can't pin an endpoint at its cap.
const IN_FLIGHT_SQL = `
  SELECT count(*)::int AS n FROM deliveries f
  WHERE f.endpoint_id = ep.id AND f.status = 'pending'
    AND f.claim_token IS NOT NULL AND f.next_attempt_at > now()`;

export class DeliveryWorker {
  readonly id: string;
  private readonly egressPolicy: EgressPolicy;
  private readonly dispatcher: Dispatcher;
  private readonly log: Logger;
  private readonly cipher: SecretCipher;
  private readonly metrics: Metrics | null;
  private stopping = false;
  private loop: Promise<void> | null = null;
  private woken = false;
  private interruptSleep: (() => void) | null = null;

  constructor(
    private readonly pool: pg.Pool,
    private readonly config: WorkerConfig,
    opts: {
      id?: string;
      egressPolicy?: EgressPolicy;
      // Tests inject DNS answers to simulate rebinding.
      resolve?: Resolver;
      log?: Logger;
      cipher?: SecretCipher;
      // Attempt counts and latency for GET /metrics, when this process serves it.
      metrics?: Metrics;
    } = {}
  ) {
    this.id = opts.id ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    this.egressPolicy = opts.egressPolicy ?? egressPolicyFromEnv();
    this.dispatcher = createGuardedAgent(this.egressPolicy, { resolve: opts.resolve });
    this.log = opts.log ?? jsonLogger;
    this.cipher = opts.cipher ?? secretCipherFromEnv();
    this.metrics = opts.metrics ?? null;
  }

  start(): void {
    this.loop ??= this.run();
  }

  // Stops claiming and waits for in-flight attempts to finish. Anything a
  // hard kill abandons instead is recovered when its lease expires.
  async stop(): Promise<void> {
    this.stopping = true;
    this.wake();
    await this.loop;
    await this.dispatcher.close();
  }

  // In-process signal from ingest: new deliveries exist, stop sleeping.
  wake(): void {
    this.woken = true;
    this.interruptSleep?.();
  }

  // One batch, start to finish: dead-letter crashed final attempts, claim up
  // to `concurrency` deliveries, deliver them all. Returns how many were
  // attempted. Tests use this for a deterministic pass; the running loop
  // in run() refills slots as they free up instead.
  async tick(): Promise<number> {
    await this.reapExhausted();
    const jobs = await this.claim(this.config.concurrency);
    await Promise.all(jobs.map((job) => this.process(job)));
    return jobs.length;
  }

  // Keeps up to `concurrency` deliveries in flight and claims more as each
  // one finishes. A receiver that hangs until the request timeout ties up
  // one slot; the others keep delivering. (Waiting for a whole batch before
  // claiming the next would hold every endpoint back behind the slowest.)
  private async run(): Promise<void> {
    this.log("info", "worker started", { worker_id: this.id });
    const inFlight = new Set<Promise<void>>();
    while (!this.stopping) {
      this.woken = false;
      try {
        const free = this.config.concurrency - inFlight.size;
        if (free === 0) {
          // Every slot is busy. No query until one frees up.
          await Promise.race(inFlight);
          continue;
        }
        await this.reapExhausted();
        const jobs = await this.claim(free);
        for (const job of jobs) {
          const p: Promise<void> = this.process(job).finally(() => {
            inFlight.delete(p);
            // A free slot is a reason to look for work, same as new events.
            this.wake();
          });
          inFlight.add(p);
        }
        if (jobs.length === free) continue;
        // Nothing else is due. Sleep until the next retry or lease expiry
        // instead of polling, so an idle database can scale to zero. wake()
        // (new events, or a slot freeing up) cuts the sleep short.
        await this.sleep(await this.msUntilNextDue());
      } catch (err) {
        this.log("error", "worker loop error", { error: String(err) });
        await this.sleep(Math.min(5_000, this.config.maxIdleMs));
      }
    }
    await Promise.all(inFlight);
    this.log("info", "worker stopped", { worker_id: this.id });
  }

  private sleep(ms: number): Promise<void> {
    if (this.woken || this.stopping) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.interruptSleep = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.interruptSleep = done;
    });
  }

  // When the next claim could succeed. A due row of an endpoint that is at
  // its cap doesn't count, or the worker would query every 25 ms while a
  // slow endpoint holds its slots. That endpoint's next chance is when one of
  // its requests finishes (wake() from process()) or a lease runs out (its
  // in-flight rows' next_attempt_at, which the min below includes).
  private async msUntilNextDue(): Promise<number> {
    const { rows } = await this.pool.query<{ ms: number | null }>(
      `SELECT EXTRACT(EPOCH FROM (min(n.at) - now())) * 1000 AS ms
       FROM endpoints ep
       CROSS JOIN LATERAL (${IN_FLIGHT_SQL}) busy
       CROSS JOIN LATERAL (
         -- Written as one range on deliveries_endpoint_due_idx, so a capped
         -- endpoint's backlog of due rows is skipped, not read. ORDER BY
         -- includes id to match that index; on next_attempt_at alone the
         -- planner may walk deliveries_due_idx through every endpoint's rows.
         SELECT d.next_attempt_at AS at FROM deliveries d
         WHERE d.endpoint_id = ep.id AND d.status = 'pending'
           AND d.next_attempt_at > CASE WHEN busy.n < $1 THEN '-infinity'::timestamptz
                                        ELSE now() END
         ORDER BY d.next_attempt_at, d.id
         LIMIT 1
       ) n`,
      [this.config.endpointConcurrency]
    );
    const ms = rows[0].ms === null ? this.config.maxIdleMs : Number(rows[0].ms);
    // Floor of 25 ms: a due row another worker is mid-claim on is skipped by
    // SKIP LOCKED, and this keeps us from spinning until it commits.
    return Math.min(this.config.maxIdleMs, Math.max(25, Math.ceil(ms)));
  }

  // Claim up to `limit` due deliveries in one autocommit statement. The row
  // locks from SKIP LOCKED last only for this statement; after it, the lease
  // (next_attempt_at pushed forward) is what keeps other workers away.
  // Claiming increments attempts, so a payload that crashes the worker every
  // time still reaches dead instead of looping forever.
  //
  // Fairness: each endpoint offers only its oldest (cap - in flight) due
  // rows, and the oldest of those across endpoints win. A single worker
  // claims one batch at a time, so with one worker the cap is exact. With
  // several, two claims that overlap usually rank an endpoint's rows the same
  // way and the loser skips the winner's locked rows, but a retry committed
  // between their snapshots can rank differently and let the endpoint go a
  // few over. That's fine for fairness; it is not a hard rate limit. The
  // due conditions are repeated in `due` on purpose: when a row changed after
  // this statement's snapshot, FOR UPDATE rechecks that WHERE against the
  // row's latest version, which is what stops us from claiming a row another
  // worker leased a moment ago.
  private async claim(limit: number): Promise<Job[]> {
    const { rows } = await this.pool.query<Job>(
      `WITH offered AS (
         SELECT top.id
         FROM endpoints ep
         CROSS JOIN LATERAL (${IN_FLIGHT_SQL}) busy
         -- The endpoint's first $5 due rows, ranked. LIMIT is the constant
         -- cap and the in-flight count is applied by rank afterwards: with
         -- LIMIT (cap - busy) the planner can't see the limit is small and
         -- may scan the whole backlog instead of a short index range.
         CROSS JOIN LATERAL (
           SELECT d.id, row_number() OVER (ORDER BY d.next_attempt_at, d.id) AS rank
           FROM deliveries d
           WHERE d.endpoint_id = ep.id AND d.status = 'pending'
             AND d.next_attempt_at <= now() AND d.attempts < COALESCE(ep.max_attempts, $4)
           ORDER BY d.next_attempt_at, d.id
           LIMIT $5
         ) top
         WHERE top.rank <= $5 - busy.n
       ), due AS (
         SELECT d.id FROM deliveries d
         WHERE d.id IN (SELECT id FROM offered)
           AND d.status = 'pending' AND d.next_attempt_at <= now()
           AND d.attempts < (SELECT COALESCE(x.max_attempts, $4) FROM endpoints x
                             WHERE x.id = d.endpoint_id)
         ORDER BY d.next_attempt_at, d.id
         LIMIT $1
         FOR UPDATE OF d SKIP LOCKED
       ), claimed AS (
         UPDATE deliveries d
         SET attempts        = d.attempts + 1,
             next_attempt_at = now() + $2::int * interval '1 millisecond',
             claim_token     = gen_random_uuid(),
             updated_at      = now()
         FROM due WHERE d.id = due.id
         RETURNING d.id, d.event_id, d.endpoint_id, d.attempts, d.claim_token
       ), expired AS (
         -- An unfinished attempt on a row we just claimed belonged to a
         -- worker whose lease ran out.
         UPDATE delivery_attempts a SET outcome = 'lease_expired'
         FROM claimed c
         WHERE a.delivery_id = c.id AND a.outcome IS NULL
       ), started AS (
         INSERT INTO delivery_attempts (delivery_id, claim_token, attempt, worker_id)
         SELECT id, claim_token, attempts, $3 FROM claimed
       )
       SELECT c.id, c.claim_token, c.attempts AS attempt,
              e.id AS event_id, e.type AS event_type, e.payload,
              e.created_at AS event_created_at, ep.url, ep.id AS endpoint_id,
              ep.format, COALESCE(ep.max_attempts, $4) AS max_attempts, ep.backoff_base_ms,
              -- One json_agg keeps each ciphertext next to its key version.
              (SELECT COALESCE(json_agg(json_build_object(
                        'encrypted', encode(s.secret_encrypted, 'base64'),
                        'key_version', s.secret_key_version)
                      ORDER BY s.created_at DESC), '[]')
               FROM (SELECT * FROM endpoint_secrets
                     WHERE endpoint_id = ep.id
                       AND (expires_at IS NULL OR expires_at > now())
                     ORDER BY created_at DESC
                     LIMIT ${MAX_LIVE_SECRETS}) s) AS secrets
       FROM claimed c
       JOIN events e ON e.id = c.event_id
       JOIN endpoints ep ON ep.id = c.endpoint_id`,
      [limit, this.config.leaseMs, this.id, this.config.maxAttempts, this.config.endpointConcurrency]
    );
    return rows;
  }

  // A worker that dies during the final allowed attempt leaves a pending row
  // that claim() will never pick up again (attempts < max fails). Once its
  // lease runs out, it goes dead.
  private async reapExhausted(): Promise<void> {
    await this.pool.query(
      `WITH dead AS (
         UPDATE deliveries
         SET status = 'dead', claim_token = NULL, updated_at = now(),
             last_error = 'retries exhausted: attempt ' || attempts
                          || ' did not finish before its lease expired'
         WHERE status = 'pending' AND next_attempt_at <= now()
           AND attempts >= COALESCE(
             (SELECT ep.max_attempts FROM endpoints ep WHERE ep.id = deliveries.endpoint_id), $1)
         RETURNING id
       )
       UPDATE delivery_attempts a SET outcome = 'lease_expired'
       FROM dead WHERE a.delivery_id = dead.id AND a.outcome IS NULL`,
      [this.config.maxAttempts]
    );
  }

  // Never throws: every failure becomes a recorded attempt or a log line.
  private async process(job: Job): Promise<void> {
    const result = await this.send(job);

    let status: "delivered" | "pending" | "dead";
    let outcome: "delivered" | "retry" | "dead";
    let delayMs: number | null = null;
    if (result.ok) {
      status = outcome = "delivered";
    } else if (job.attempt >= job.max_attempts) {
      status = outcome = "dead";
    } else {
      status = "pending";
      outcome = "retry";
      const { backoffCapMs } = this.config;
      const backoffBaseMs = job.backoff_base_ms ?? this.config.backoffBaseMs;
      const jittered = backoffDelayMs(job.attempt, backoffBaseMs, backoffCapMs);
      delayMs = Math.min(backoffCapMs, Math.max(jittered, result.retryAfterMs ?? 0));
    }

    try {
      // Fenced on claim_token: if our lease expired and another worker
      // re-claimed the row, the token has changed and this write matches
      // nothing. The attempt row is still filled in, marked lease_expired.
      const { rows } = await this.pool.query<{ owned: boolean }>(
        `WITH d AS (
           UPDATE deliveries
           SET status           = $3,
               next_attempt_at  = CASE WHEN $4::int IS NULL THEN next_attempt_at
                                       ELSE now() + $4::int * interval '1 millisecond' END,
               claim_token      = NULL,
               last_status_code = $5,
               last_error       = $6,
               updated_at       = now()
           WHERE id = $1 AND claim_token = $2 AND status = 'pending'
           RETURNING id
         )
         UPDATE delivery_attempts
         SET finished_at = now(), duration_ms = $7, status_code = $5, error = $6,
             response_snippet = $8,
             outcome = CASE WHEN EXISTS (SELECT 1 FROM d) THEN $9 ELSE 'lease_expired' END
         WHERE claim_token = $2
         RETURNING EXISTS (SELECT 1 FROM d) AS owned`,
        [
          job.id,
          job.claim_token,
          status,
          delayMs,
          result.statusCode,
          result.error,
          result.durationMs,
          result.snippet,
          outcome,
        ]
      );
      const owned = rows[0]?.owned ?? false;
      this.metrics?.recordAttempt(owned ? outcome : "lease_lost", result.durationMs, result.ok);
      if (!owned) {
        this.log("warn", "lease lost before result was recorded; another worker owns this delivery", {
          delivery_id: job.id,
          attempt: job.attempt,
        });
      }
    } catch (err) {
      // The row keeps its lease and becomes due again when it expires, so a
      // failed write here costs a duplicate send, never a lost event.
      this.metrics?.recordAttempt("record_failed", result.durationMs, result.ok);
      this.log("error", "failed to record attempt result", {
        delivery_id: job.id,
        error: String(err),
      });
    }
  }

  private async send(job: Job): Promise<SendResult> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    try {
      // The URL host is re-checked on every attempt because an IP literal
      // never reaches the guarded lookup, and the URL may predate the guard.
      const url = new URL(job.url);
      checkUrl(url, this.egressPolicy);
      if (job.secrets.length === 0) throw new Error("endpoint has no active signing secret");
      const secrets = job.secrets.map((s) =>
        this.cipher.decrypt(
          { encrypted: Buffer.from(s.encrypted, "base64"), keyVersion: s.key_version },
          job.endpoint_id
        )
      );

      // Discord endpoints get a Discord message; everyone else the Standard
      // Webhooks envelope. The signature headers go out either way (Discord
      // ignores them), so nothing below depends on the format.
      const body = JSON.stringify(
        job.format === "discord"
          ? renderDiscordMessage(job.event_type, job.payload, job.event_created_at)
          : {
              type: job.event_type,
              timestamp: job.event_created_at.toISOString(),
              data: job.payload,
            }
      );
      // Signed per attempt with a fresh timestamp and the current secrets, so
      // retries and replays pass the receiver's replay window and rotation.
      const timestamp = Math.floor(Date.now() / 1000);
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Dispatchly/0.1",
          // The event id, the same on every attempt: receivers dedupe on it.
          "webhook-id": job.event_id,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": signatureHeader(secrets, job.event_id, timestamp, body),
        },
        body,
        // Never follow redirects: a 3xx could bounce us to an internal
        // address after the destination check passed.
        redirect: "manual",
        signal: AbortSignal.timeout(this.config.requestTimeoutMs),
        dispatcher: this.dispatcher,
      });
      const snippet = await readSnippet(res);
      const ok = res.status >= 200 && res.status < 300;
      const retryable = res.status === 429 || res.status === 503;
      return {
        ok,
        statusCode: res.status,
        error: ok
          ? null
          : res.status >= 300 && res.status < 400
            ? `HTTP ${res.status} (redirects are not followed)`
            : `HTTP ${res.status}`,
        snippet,
        retryAfterMs: retryable ? parseRetryAfterMs(res.headers.get("retry-after")) : null,
        durationMs: elapsed(),
      };
    } catch (err) {
      return {
        ok: false,
        statusCode: null,
        error: describeError(err, this.config.requestTimeoutMs),
        snippet: null,
        retryAfterMs: null,
        durationMs: elapsed(),
      };
    }
  }
}

async function readSnippet(res: Response): Promise<string | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < SNIPPET_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } catch {
    // A body that errors or times out doesn't change the status we got.
  } finally {
    reader.cancel().catch(() => {});
  }
  const text = cleanText(Buffer.concat(chunks).subarray(0, SNIPPET_BYTES).toString("utf8"));
  return text || null;
}

function describeError(err: unknown, timeoutMs: number): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError") return `timeout after ${timeoutMs}ms`;
    // fetch wraps network errors as TypeError("fetch failed") with the cause.
    const cause = err.cause as { code?: string; message?: string } | undefined;
    const detail = cause?.code ?? cause?.message;
    return cleanText(detail ? `${err.message}: ${detail}` : err.message).slice(0, 500);
  }
  return cleanText(String(err)).slice(0, 500);
}

// Postgres TEXT can't hold NUL bytes, and receivers control these strings.
function cleanText(s: string): string {
  return s.replaceAll("\u0000", "");
}
