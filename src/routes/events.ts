import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { ingestEvent } from "../ingest.js";

const CreateEvent = z.object({
  type: z.string().min(1),
  payload: z.record(z.unknown()),
});

export async function eventRoutes(
  app: FastifyInstance,
  opts: { pool: pg.Pool; onDeliveriesCreated?: () => void }
) {
  const { pool } = opts;
  app.post("/events", async (req, reply) => {
    const parsed = CreateEvent.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const { type, payload } = parsed.data;
    const idempotencyKey =
      (req.headers["idempotency-key"] as string | undefined) ?? null;

    const result = await ingestEvent(pool, { type, payload, idempotencyKey });
    switch (result.kind) {
      case "created":
        if (result.deliveriesCreated > 0) opts.onDeliveriesCreated?.();
        return reply.code(201).send({
          event_id: result.eventId,
          deliveries_created: result.deliveriesCreated,
        });
      // A retry of the same request gets the original event id.
      case "duplicate":
        return reply.code(200).send({ event_id: result.eventId });
      // The same key with a different body is a client bug (say, a key
      // reused across orders); returning the old id would silently drop the
      // new event, so refuse it, as Stripe does.
      case "conflict":
        return reply.code(422).send({
          error:
            "Idempotency-Key was already used with a different request body; " +
            "use a new key for a new event",
        });
    }
  });
}
