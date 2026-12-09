import type pg from "pg";

// The one way an event enters the system. POST /events, provider webhooks
// (/inbound/:id) and the public demo all come through here, so they share the
// same guarantee: the event and every delivery row for it commit in one
// transaction, and a repeated idempotency key never creates a second event.

export interface IngestInput {
  type: string;
  payload: Record<string, unknown>;
  idempotencyKey: string | null;
  // The inbound source it came from, if any.
  sourceId?: string | null;
  // Deliver to exactly these endpoints instead of fanning out by
  // subscription. Used by the demo, whose events must not reach real
  // endpoints that subscribe to everything.
  endpointIds?: string[];
}

export type IngestResult =
  | { kind: "created"; eventId: string; deliveriesCreated: number }
  // Same key, same body: a retry of a request that already succeeded.
  | { kind: "duplicate"; eventId: string }
  // Same key, different body: a client bug (a key reused for another event).
  | { kind: "conflict"; eventId: string };

export async function ingestEvent(pool: pg.Pool, input: IngestInput): Promise<IngestResult> {
  const { type, payload, idempotencyKey } = input;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // ON CONFLICT DO NOTHING avoids the check-then-insert race: two
    // concurrent requests with the same key both attempt the INSERT; exactly
    // one wins, the other silently inserts nothing and falls through to the
    // lookup below.
    const { rows: inserted } = await client.query<{ id: string }>(
      `INSERT INTO events (type, payload, idempotency_key, source_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [type, payload, idempotencyKey, input.sourceId ?? null]
    );

    if (inserted.length === 0) {
      // jsonb equality ignores key order and whitespace, so only a real
      // difference in content counts as a conflict.
      const { rows: existing } = await client.query<{ id: string; same: boolean }>(
        `SELECT id, (type = $2 AND payload = $3::jsonb) AS same
         FROM events WHERE idempotency_key = $1`,
        [idempotencyKey, type, payload]
      );
      await client.query("COMMIT");
      const eventId = existing[0].id;
      return existing[0].same ? { kind: "duplicate", eventId } : { kind: "conflict", eventId };
    }

    const eventId = inserted[0].id;
    // Single INSERT…SELECT fans out to every active endpoint whose
    // subscription matches: empty event_types means "all types". Demo
    // endpoints are left out; they only get events addressed to them.
    const { rows: deliveries } = input.endpointIds
      ? await client.query<{ id: string }>(
          `INSERT INTO deliveries (event_id, endpoint_id)
           SELECT $1, id FROM endpoints
           WHERE active = TRUE AND id = ANY($2::uuid[])
           RETURNING id`,
          [eventId, input.endpointIds]
        )
      : await client.query<{ id: string }>(
          `INSERT INTO deliveries (event_id, endpoint_id)
           SELECT $1, id FROM endpoints
           WHERE active = TRUE AND demo_slot IS NULL
             AND (cardinality(event_types) = 0 OR $2 = ANY(event_types))
           RETURNING id`,
          [eventId, type]
        );

    await client.query("COMMIT");
    return { kind: "created", eventId, deliveriesCreated: deliveries.length };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
