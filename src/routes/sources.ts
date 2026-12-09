import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { ingestEvent } from "../ingest.js";
import {
  InboundError,
  verifyInbound,
  type SourceInfo,
  type SourceKind,
} from "../integrations/providers.js";
import type { SecretCipher } from "../security/encryption.js";

// Inbound sources: providers that send webhooks INTO Dispatchly.
//
//   POST /sources          (API key)  register GitHub or Stripe, get a URL
//   GET  /sources          (API key)  list them, never with secrets
//   POST /inbound/:id      (public)   where the provider sends its webhooks
//
// /inbound is public because GitHub and Stripe can't send our API key. The
// provider's signature is the authentication instead: a request without a
// valid one is refused before anything is written.

const CreateSource = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("github"),
      name: z.string().min(1).max(100),
      // Optional: GitHub accepts any secret you type into the webhook form,
      // so by default we generate a strong one and return it once.
      secret: z.string().min(16).max(256).optional(),
    }),
    z.object({
      kind: z.literal("stripe"),
      name: z.string().min(1).max(100),
      // Stripe generates the secret; copy it from the Stripe dashboard.
      secret: z.string().regex(/^whsec_[A-Za-z0-9+/=_-]{16,250}$/, "expected Stripe's whsec_ secret"),
    }),
  ]);

const Id = z.object({ id: z.string().uuid() });

// GitHub's largest payloads (big pushes) run to a few hundred KB; it caps
// them at 25 MB, but nothing we want to relay is near that.
const INBOUND_BODY_LIMIT = 1024 * 1024;

export async function sourceRoutes(
  app: FastifyInstance,
  opts: { pool: pg.Pool; cipher: SecretCipher; onDeliveriesCreated?: () => void }
) {
  const { pool, cipher } = opts;

  app.post("/sources", async (req, reply) => {
    const parsed = CreateSource.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { kind, name } = parsed.data;
    const generated = parsed.data.secret === undefined;
    const secret = parsed.data.secret ?? randomBytes(32).toString("base64url");

    // Bound to the source id like endpoint secrets are, so a ciphertext
    // copied onto another row fails to decrypt.
    const id = randomUUID();
    const { encrypted, keyVersion } = cipher.encrypt(secret, id);
    const { rows } = await pool.query(
      `INSERT INTO sources (id, kind, name, secret_encrypted, secret_key_version)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, kind, name, active, created_at`,
      [id, kind, name, encrypted, keyVersion]
    );
    return reply.code(201).send({
      ...rows[0],
      inbound_path: `/inbound/${id}`,
      // Shown once, and only when we made it. A secret the caller supplied
      // (Stripe's) is never echoed back.
      ...(generated ? { secret } : {}),
    });
  });

  app.get("/sources", async () => {
    const { rows } = await pool.query(
      `SELECT id, kind, name, active, created_at, '/inbound/' || id AS inbound_path
       FROM sources ORDER BY created_at DESC`
    );
    return rows;
  });

  // Encapsulated so the raw-body parser applies to /inbound only; every other
  // route keeps Fastify's JSON parsing.
  await app.register(async (inbound) => {
    inbound.removeAllContentTypeParsers();
    inbound.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: INBOUND_BODY_LIMIT },
      (_req, body, done) => done(null, body));

    inbound.post("/inbound/:id", async (req, reply) => {
      const params = Id.safeParse(req.params);
      if (!params.success) return reply.code(404).send({ error: "source not found" });
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        return reply.code(400).send({ error: "empty body" });
      }

      const { rows } = await pool.query<{
        id: string;
        kind: SourceKind;
        name: string;
        secret_encrypted: Buffer;
        secret_key_version: number;
      }>(
        `SELECT id, kind, name, secret_encrypted, secret_key_version
         FROM sources WHERE id = $1 AND active`,
        [params.data.id]
      );
      const row = rows[0];
      if (!row) return reply.code(404).send({ error: "source not found" });

      const source: SourceInfo = { id: row.id, kind: row.kind, name: row.name };
      const secret = cipher.decrypt(
        { encrypted: row.secret_encrypted, keyVersion: row.secret_key_version },
        row.id
      );

      let event;
      try {
        event = verifyInbound(source.kind, req.headers, body, secret);
      } catch (err) {
        if (!(err instanceof InboundError)) throw err;
        req.log.warn({ source_id: source.id, reason: err.message }, "inbound webhook rejected");
        const hint =
          source.kind === "github" && err.message.includes("JSON")
            ? " (set the GitHub webhook's content type to application/json)"
            : "";
        return reply.code(err.statusCode).send({ error: err.message + hint });
      }

      const result = await ingestEvent(pool, {
        type: event.type,
        payload: { ...event.payload, source: { id: source.id, name: source.name } },
        // Scoped by source as well as provider: two sources never share keys.
        idempotencyKey: `${source.id}:${event.idempotencyKey}`,
        sourceId: source.id,
      });
      if (result.kind === "created") {
        if (result.deliveriesCreated > 0) opts.onDeliveriesCreated?.();
        return reply.code(202).send({
          event_id: result.eventId,
          type: event.type,
          deliveries_created: result.deliveriesCreated,
        });
      }
      // The provider retried or redelivered something we already have.
      // Answer 2xx either way: a non-2xx would make it retry forever. A
      // signed body that differs from the stored one is logged, not refused.
      if (result.kind === "conflict") {
        req.log.warn({ source_id: source.id, event_id: result.eventId },
          "provider resent an event id with a different body; kept the first");
      }
      return reply.code(200).send({ event_id: result.eventId, duplicate: true });
    });
  });
}
