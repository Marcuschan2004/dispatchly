import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import type pg from "pg";
import { buildApp } from "../src/app.js";
import { createApiKey } from "../src/auth/api-keys.js";
import { RateLimiter } from "../src/demo.js";
import { DeliveryWorker, workerConfig } from "../src/delivery/worker.js";
import { createTestDatabase, localPolicy, testCipher, waitFor } from "./helpers.js";

async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as net.AddressInfo;
  await new Promise((r) => srv.close(r));
  return port;
}

let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;
let worker: DeliveryWorker;
let base: string;

before(async () => {
  pool = await createTestDatabase();
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  // Auth on: the demo routes must work without a key.
  worker = new DeliveryWorker(
    pool,
    workerConfig({ leaseMs: 4000, requestTimeoutMs: 2000, maxIdleMs: 200, backoffCapMs: 4000 }),
    { egressPolicy: localPolicy(base), cipher: testCipher, log: () => {} }
  );
  app = await buildApp({
    pool,
    cipher: testCipher,
    demo: { publicUrl: base },
    onDeliveriesCreated: () => worker.wake(),
  });
  await app.listen({ port, host: "127.0.0.1" });
  worker.start();
});

after(async () => {
  await worker.stop();
  await app.close();
  await pool.end();
});

type DemoDelivery = { id: string; slot: string; status: string; attempts: number; log: { status_code: number; response: string }[] };

async function demoState(eventId: string): Promise<DemoDelivery[]> {
  const res = await fetch(`${base}/demo/events/${eventId}`);
  assert.equal(res.status, 200);
  return (await res.json()).deliveries;
}

describe("public demo", () => {
  test("serves the page with a strict CSP, no key needed", async () => {
    const res = await fetch(`${base}/demo`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-security-policy")!, /script-src 'sha256-/);
    assert.match(await res.text(), /Send an event/);
  });

  test("an event is delivered, retried and dead-lettered for real, and replay recovers it", async () => {
    const sent = await fetch(`${base}/demo/events`, { method: "POST" });
    assert.equal(sent.status, 201);
    const { event_id } = await sent.json();

    const settled = await waitFor(
      "demo deliveries to settle",
      async () => {
        const ds = await demoState(event_id);
        return ds.every((d) => d.status !== "pending") && ds;
      },
      30_000
    );
    const by = Object.fromEntries(settled.map((d) => [d.slot, d]));
    assert.equal(by.ok.status, "delivered");
    assert.equal(by.ok.attempts, 1);
    assert.equal(by.flaky.status, "delivered");
    assert.deepEqual(by.flaky.log.map((a) => a.status_code), [503, 503, 200]);
    assert.equal(by.down.status, "dead");
    assert.deepEqual(by.down.log.map((a) => a.status_code), [500, 500, 500]);
    // The receivers checked the HMAC signature on every request.
    for (const d of settled) for (const a of d.log) assert.equal(JSON.parse(a.response).verified, true);

    const replay = await fetch(`${base}/demo/deliveries/${by.down.id}/replay`, { method: "POST" });
    assert.equal(replay.status, 202);
    const again = await fetch(`${base}/demo/deliveries/${by.ok.id}/replay`, { method: "POST" });
    assert.equal(again.status, 409, "only dead deliveries replay");

    await waitFor("replayed delivery", async () => {
      const ds = await demoState(event_id);
      return ds.find((d) => d.slot === "down")?.status === "delivered";
    }, 15_000);
  });

  test("the receivers refuse unsigned requests", async () => {
    const res = await fetch(`${base}/demo/sink/ok`, {
      method: "POST",
      headers: { "content-type": "application/json", "webhook-id": "x", "webhook-timestamp": "1", "webhook-signature": "v1,AAAA" },
      body: "{}",
    });
    assert.equal(res.status, 401);
  });

  test("demo routes can't read or replay real traffic", async () => {
    const { key } = await createApiKey(pool, "t");
    const real = await fetch(`${base}/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ type: "order.paid", payload: { secret: 1 } }),
    });
    assert.equal(real.status, 201);
    const { event_id } = await real.json();
    assert.equal((await fetch(`${base}/demo/events/${event_id}`)).status, 404);
    // And real event fan-out never reaches the demo endpoints.
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM deliveries WHERE event_id = $1`, [event_id]);
    assert.equal(rows[0].n, 0);
  });

  test("restarting doesn't duplicate the demo endpoints", async () => {
    const again = await buildApp({ pool, cipher: testCipher, demo: { publicUrl: base } });
    await again.close();
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM endpoints WHERE demo_slot IS NOT NULL`);
    assert.equal(rows[0].n, 3);
    const { rows: secrets } = await pool.query(
      `SELECT count(*)::int AS n FROM endpoint_secrets s JOIN endpoints e ON e.id = s.endpoint_id WHERE e.demo_slot IS NOT NULL`
    );
    assert.equal(secrets[0].n, 3);
  });
});

describe("RateLimiter", () => {
  test("caps each address and the total, per window", () => {
    let t = 0;
    const rl = new RateLimiter(3, 2, 1000, () => t);
    assert.ok(rl.allow("a"));
    assert.ok(rl.allow("a"));
    assert.ok(!rl.allow("a"), "per-address cap");
    assert.ok(rl.allow("b"));
    assert.ok(!rl.allow("c"), "total cap");
    t = 1000;
    assert.ok(rl.allow("a"), "new window");
  });
});
