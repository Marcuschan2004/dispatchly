import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ingestEvent } from "./ingest.js";
import { REQUEUE } from "./routes/deliveries.js";
import type { SecretCipher } from "./security/encryption.js";
import { newSecret } from "./security/secrets.js";
import { verifyWebhook, WebhookVerificationError } from "./security/signing.js";
import { DEMO_CSP, DEMO_HTML } from "./demo-page.js";

// The public demo at /demo: a visitor sends one event and watches Dispatchly
// deliver it, retry it and dead-letter it, live.
//
// Nothing is simulated. The event goes through the same ingest transaction,
// queue, worker, signing and SSRF-checked HTTP client as real traffic. The
// three receivers are routes on this same server, reached over the public
// internet at DEMO_PUBLIC_URL, and each one verifies the HMAC signature
// before answering:
//
//   ok     answers 200
//   flaky  answers 503 twice, then 200          (shows retry + backoff)
//   down   answers 500 three times, then 200    (dead-letters after its 3
//                                                attempts; replay fixes it)
//
// Isolation from real traffic: demo endpoints have demo_slot set, which the
// normal fan-out skips, and demo events are addressed to the demo endpoints
// only. The public routes can read and replay demo deliveries, nothing else.

export const DEMO_EVENT_TYPE = "demo.ping";

type Slot = "ok" | "flaky" | "down";
const SLOTS: Slot[] = ["ok", "flaky", "down"];

// Fast retries so the whole story plays out in seconds. Backoff has full
// jitter: retry n waits random(0, 2s * 2^(n-1)).
const POLICY: Record<Slot, { maxAttempts: number; failFirst: number }> = {
  ok: { maxAttempts: 3, failFirst: 0 },
  flaky: { maxAttempts: 4, failFirst: 2 },
  down: { maxAttempts: 3, failFirst: 3 },
};
const DEMO_BACKOFF_BASE_MS = 2000;

export interface DemoConfig {
  // Where this server is reachable from the internet, e.g.
  // https://dispatchly-5yii.onrender.com. Unset = demo off.
  publicUrl: string;
}

export function demoConfigFromEnv(env = process.env): DemoConfig | null {
  const raw = env.DEMO_PUBLIC_URL;
  if (!raw) return null;
  const url = new URL(raw);
  return { publicUrl: url.origin };
}

interface DemoState {
  endpointIds: Record<Slot, string>;
  secrets: Record<Slot, string>;
}

// Creates the three demo endpoints if they don't exist, points them at this
// server's public URL, and returns their ids and signing secrets. Safe to run
// on every boot and from several processes at once.
export async function setupDemo(
  pool: pg.Pool,
  cipher: SecretCipher,
  config: DemoConfig
): Promise<DemoState> {
  const endpointIds = {} as Record<Slot, string>;
  const secrets = {} as Record<Slot, string>;
  for (const slot of SLOTS) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const id = randomUUID();
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO endpoints (id, url, event_types, demo_slot, max_attempts, backoff_base_ms)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (demo_slot) DO UPDATE
           SET url = EXCLUDED.url, event_types = EXCLUDED.event_types, active = TRUE,
               max_attempts = EXCLUDED.max_attempts, backoff_base_ms = EXCLUDED.backoff_base_ms
         RETURNING id`,
        [
          id,
          `${config.publicUrl}/demo/sink/${slot}`,
          [DEMO_EVENT_TYPE],
          slot,
          POLICY[slot].maxAttempts,
          DEMO_BACKOFF_BASE_MS,
        ]
      );
      const endpointId = rows[0].id;
      // Lock the endpoint so two booting processes don't both add a secret.
      await client.query(`SELECT 1 FROM endpoints WHERE id = $1 FOR UPDATE`, [endpointId]);
      const { rows: current } = await client.query<{ secret_encrypted: Buffer; secret_key_version: number }>(
        `SELECT secret_encrypted, secret_key_version FROM endpoint_secrets
         WHERE endpoint_id = $1 AND expires_at IS NULL`,
        [endpointId]
      );
      let secret: string;
      if (current[0] && current[0].secret_key_version === cipher.keyVersion) {
        secret = cipher.decrypt(
          { encrypted: current[0].secret_encrypted, keyVersion: current[0].secret_key_version },
          endpointId
        );
      } else {
        // No secret yet, or one under an old encryption key: the demo owns
        // these endpoints, so it just replaces it.
        secret = newSecret();
        const { encrypted, keyVersion } = cipher.encrypt(secret, endpointId);
        await client.query(`DELETE FROM endpoint_secrets WHERE endpoint_id = $1`, [endpointId]);
        await client.query(
          `INSERT INTO endpoint_secrets (endpoint_id, secret_encrypted, secret_key_version)
           VALUES ($1, $2, $3)`,
          [endpointId, encrypted, keyVersion]
        );
      }
      await client.query("COMMIT");
      endpointIds[slot] = endpointId;
      secrets[slot] = secret;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
  return { endpointIds, secrets };
}

// A fixed-window counter. The demo is public and every click writes to
// Postgres, so both the whole demo and each address get a budget.
export class RateLimiter {
  private windowStart = 0;
  private total = 0;
  private perKey = new Map<string, number>();
  constructor(
    private readonly totalPerWindow: number,
    private readonly perKeyPerWindow: number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now
  ) {}

  allow(key: string): boolean {
    const t = this.now();
    if (t - this.windowStart >= this.windowMs) {
      this.windowStart = t;
      this.total = 0;
      this.perKey.clear();
    }
    const mine = this.perKey.get(key) ?? 0;
    if (this.total >= this.totalPerWindow || mine >= this.perKeyPerWindow) return false;
    this.total++;
    this.perKey.set(key, mine + 1);
    return true;
  }
}

// How many times each demo receiver has seen each webhook-id. In memory on
// purpose: the receivers stand in for someone else's server. Entries expire
// after an hour and the map is capped, so it can't grow without bound.
class CallCounter {
  private counts = new Map<string, { n: number; at: number }>();
  next(key: string): number {
    const now = Date.now();
    if (this.counts.size > 10_000) {
      for (const [k, v] of this.counts) if (now - v.at > 3_600_000) this.counts.delete(k);
      if (this.counts.size > 10_000) this.counts.clear();
    }
    const n = (this.counts.get(key)?.n ?? 0) + 1;
    this.counts.set(key, { n, at: now });
    return n;
  }
}

const EventId = z.object({ id: z.string().uuid() });
const SlotParam = z.object({ slot: z.enum(["ok", "flaky", "down"]) });

export const DEMO_PUBLIC_ROUTES = [
  "/demo",
  "/demo/events",
  "/demo/events/:id",
  "/demo/deliveries/:id/replay",
  "/demo/sink/:slot",
];

export async function demoRoutes(
  app: FastifyInstance,
  opts: {
    pool: pg.Pool;
    cipher: SecretCipher;
    config: DemoConfig | null;
    onDeliveriesCreated?: () => void;
    limiter?: RateLimiter;
  }
) {
  const { pool } = opts;
  const state = opts.config ? await setupDemo(pool, opts.cipher, opts.config) : null;
  const demoIds = state ? Object.values(state.endpointIds) : [];
  const limiter = opts.limiter ?? new RateLimiter(60, 10);
  const calls = new CallCounter();

  app.get("/demo", async (_req, reply) =>
    reply
      .type("text/html; charset=utf-8")
      .header("content-security-policy", DEMO_CSP)
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "no-referrer")
      .header("cache-control", "public, max-age=300")
      .send(DEMO_HTML)
  );

  const off = { error: "the demo is not enabled on this server" };

  app.post("/demo/events", async (req, reply) => {
    if (!state) return reply.code(503).send(off);
    if (!limiter.allow(req.ip)) {
      return reply.code(429).header("retry-after", "60").send({ error: "slow down: try again in a minute" });
    }
    const result = await ingestEvent(pool, {
      type: DEMO_EVENT_TYPE,
      payload: { message: "Hello from the Dispatchly demo", sent_at: new Date().toISOString() },
      idempotencyKey: null,
      endpointIds: demoIds,
    });
    if (result.kind !== "created") throw new Error("demo event without an idempotency key collided");
    opts.onDeliveriesCreated?.();
    return reply.code(201).send({ event_id: result.eventId });
  });

  // Everything the page needs to draw one event: each delivery and its
  // attempt log. Only demo events are readable here.
  app.get("/demo/events/:id", async (req, reply) => {
    const params = EventId.safeParse(req.params);
    if (!params.success) return reply.code(404).send({ error: "event not found" });
    const { rows } = await pool.query(
      `SELECT d.id, ep.demo_slot AS slot, d.status, d.attempts, ep.max_attempts,
              d.next_attempt_at, d.claim_token IS NOT NULL AS in_flight,
              d.last_status_code, d.last_error,
              COALESCE((
                SELECT json_agg(json_build_object(
                         'attempt', a.attempt, 'started_at', a.started_at,
                         'duration_ms', a.duration_ms, 'status_code', a.status_code,
                         'error', a.error, 'outcome', a.outcome,
                         'response', left(a.response_snippet, 200))
                       ORDER BY a.id)
                FROM delivery_attempts a WHERE a.delivery_id = d.id), '[]') AS log
       FROM deliveries d
       JOIN events e ON e.id = d.event_id
       JOIN endpoints ep ON ep.id = d.endpoint_id
       WHERE d.event_id = $1 AND e.type = $2 AND ep.demo_slot IS NOT NULL
       ORDER BY array_position(ARRAY['ok','flaky','down'], ep.demo_slot)`,
      [params.data.id, DEMO_EVENT_TYPE]
    );
    if (rows.length === 0) return reply.code(404).send({ error: "event not found" });
    return reply.header("cache-control", "no-store").send({ now: new Date().toISOString(), deliveries: rows });
  });

  // Replay a dead demo delivery: the same UPDATE as POST /deliveries/:id/replay,
  // limited to demo endpoints.
  app.post("/demo/deliveries/:id/replay", async (req, reply) => {
    if (!state) return reply.code(503).send(off);
    const params = EventId.safeParse(req.params);
    if (!params.success) return reply.code(404).send({ error: "delivery not found" });
    if (!limiter.allow(req.ip)) {
      return reply.code(429).header("retry-after", "60").send({ error: "slow down: try again in a minute" });
    }
    const { rowCount } = await pool.query(
      `UPDATE deliveries d SET ${REQUEUE}
       WHERE d.id = $1 AND d.status = 'dead' AND d.endpoint_id = ANY($2::uuid[])`,
      [params.data.id, demoIds]
    );
    if (rowCount === 0) return reply.code(409).send({ error: "only a dead demo delivery can be replayed" });
    opts.onDeliveriesCreated?.();
    return reply.code(202).send({ replayed: true });
  });

  // The three receivers. Raw body, because the signature covers the exact
  // bytes; encapsulated so the rest of the app keeps normal JSON parsing.
  await app.register(async (sink) => {
    sink.removeAllContentTypeParsers();
    sink.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 64 * 1024 },
      (_req, body, done) => done(null, body));

    sink.post("/demo/sink/:slot", async (req, reply) => {
      const params = SlotParam.safeParse(req.params);
      if (!params.success || !state) return reply.code(404).send({ error: "no such receiver" });
      const slot = params.data.slot;
      let id: string;
      try {
        ({ id } = verifyWebhook(req.headers, req.body as Buffer, state.secrets[slot]));
      } catch (err) {
        if (err instanceof WebhookVerificationError) {
          return reply.code(401).send({ verified: false, reason: err.reason });
        }
        throw err;
      }
      const call = calls.next(`${slot}:${id}`);
      const fail = call <= POLICY[slot].failFirst;
      const status = fail ? (slot === "flaky" ? 503 : 500) : 200;
      return reply.code(status).send({
        verified: true,
        receiver: slot,
        call,
        result: fail ? (slot === "flaky" ? "temporarily unavailable" : "receiver is down") : "accepted",
      });
    });
  });
}
