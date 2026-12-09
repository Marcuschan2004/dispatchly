import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type pg from "pg";
import { buildApp } from "../src/app.js";
import { createApiKey } from "../src/auth/api-keys.js";
import { DeliveryWorker, workerConfig } from "../src/delivery/worker.js";
import {
  InboundError,
  verifyGitHub,
  verifyStripe,
} from "../src/integrations/providers.js";
import {
  formatMoney,
  isDiscordWebhookUrl,
  renderDiscordMessage,
} from "../src/integrations/discord.js";
import {
  createTestDatabase,
  localPolicy,
  resetTables,
  startReceiver,
  testCipher,
} from "./helpers.js";

// ---------- signing helpers, written from the providers' docs ----------

function githubHeaders(body: string, secret: string, event = "push", delivery = randomUUID()) {
  return {
    "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
    "x-github-event": event,
    "x-github-delivery": delivery,
    "content-type": "application/json",
  };
}

function stripeHeader(body: string, secret: string, t = Math.floor(Date.now() / 1000)) {
  const sig = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${sig}`;
}

const STRIPE_SECRET = "whsec_" + "a".repeat(32);

describe("GitHub signature check", () => {
  const body = JSON.stringify({ ref: "refs/heads/main", repository: { full_name: "m/r" }, sender: { login: "marcus" } });

  test("a correctly signed delivery becomes a github.<event> event", () => {
    const delivery = randomUUID();
    const ev = verifyGitHub(githubHeaders(body, "s3cret-s3cret-123", "push", delivery), Buffer.from(body), "s3cret-s3cret-123");
    assert.equal(ev.type, "github.push");
    assert.equal(ev.idempotencyKey, `github:${delivery}`);
    assert.equal(ev.payload.repository, "m/r");
    assert.equal(ev.payload.sender, "marcus");
  });

  test("the wrong secret is refused with 401", () => {
    assert.throws(
      () => verifyGitHub(githubHeaders(body, "other-secret-12345"), Buffer.from(body), "s3cret-s3cret-123"),
      (e: unknown) => e instanceof InboundError && e.statusCode === 401
    );
  });

  test("one changed byte in the body breaks the signature", () => {
    const headers = githubHeaders(body, "s3cret-s3cret-123");
    const tampered = Buffer.from(body.replace("main", "mainx"));
    assert.throws(() => verifyGitHub(headers, tampered, "s3cret-s3cret-123"), /signature/);
  });

  test("missing headers and junk signatures are rejected, not crashed on", () => {
    assert.throws(() => verifyGitHub({}, Buffer.from(body), "x"), (e: unknown) => (e as InboundError).statusCode === 400);
    const headers = { ...githubHeaders(body, "x"), "x-hub-signature-256": "sha256=zz-not-hex" };
    assert.throws(() => verifyGitHub(headers, Buffer.from(body), "x"), (e: unknown) => (e as InboundError).statusCode === 401);
  });
});

describe("Stripe signature check", () => {
  const body = JSON.stringify({ id: "evt_123", type: "payment_intent.succeeded", livemode: false, data: { object: { amount: 1999, currency: "usd" } } });
  const now = 1_800_000_000;

  test("a correctly signed event becomes stripe.<type>", () => {
    const ev = verifyStripe({ "stripe-signature": stripeHeader(body, STRIPE_SECRET, now) }, Buffer.from(body), STRIPE_SECRET, { now });
    assert.equal(ev.type, "stripe.payment_intent.succeeded");
    assert.equal(ev.idempotencyKey, "stripe:evt_123");
  });

  test("any matching v1 entry is enough (Stripe sends several while a secret rolls)", () => {
    const good = stripeHeader(body, STRIPE_SECRET, now);
    const header = `t=${now},v1=${"0".repeat(64)},${good.split(",")[1]}`;
    assert.doesNotThrow(() => verifyStripe({ "stripe-signature": header }, Buffer.from(body), STRIPE_SECRET, { now }));
  });

  test("a valid signature older than 5 minutes is refused", () => {
    const header = stripeHeader(body, STRIPE_SECRET, now - 301);
    assert.throws(() => verifyStripe({ "stripe-signature": header }, Buffer.from(body), STRIPE_SECRET, { now }), /window/);
  });

  test("a forged signature is refused before the timestamp is trusted", () => {
    const header = `t=${now},v1=${"ab".repeat(32)}`;
    assert.throws(() => verifyStripe({ "stripe-signature": header }, Buffer.from(body), STRIPE_SECRET, { now }), /does not match/);
  });
});

describe("Discord rendering", () => {
  const at = new Date("2026-12-08T20:00:00Z");

  test("a push lists its commits and links the compare view", () => {
    const msg = renderDiscordMessage("github.push", {
      provider: "github",
      repository: "m/dispatchly",
      sender: "marcus",
      source: { name: "my repos" },
      data: {
        ref: "refs/heads/main",
        compare: "https://github.com/m/dispatchly/compare/a...b",
        commits: [
          { id: "abcdef1234", message: "Fix retry\n\nlong body", author: { username: "marcus" } },
          { id: "1234567890", message: "Add docs", author: { name: "Marcus" } },
        ],
      },
    }, at);
    const e = msg.embeds[0];
    assert.equal(e.title, "[m/dispatchly] 2 new commits to main");
    assert.equal(e.url, "https://github.com/m/dispatchly/compare/a...b");
    assert.match(e.description!, /`abcdef1` Fix retry · marcus/);
    assert.doesNotMatch(e.description!, /long body/);
    assert.match(e.footer.text, /my repos/);
  });

  test("@everyone in event text is never a ping", () => {
    const msg = renderDiscordMessage("github.push", {
      provider: "github",
      data: { ref: "refs/heads/x", commits: [{ id: "1", message: "@everyone hi" }] },
    }, at);
    assert.deepEqual(msg.allowed_mentions, { parse: [] });
  });

  test("a merged PR says merged, not closed", () => {
    const msg = renderDiscordMessage("github.pull_request", {
      provider: "github", repository: "m/r", action: "closed",
      data: { pull_request: { number: 7, title: "Add Discord", merged: true, html_url: "https://github.com/m/r/pull/7" } },
    }, at);
    assert.equal(msg.embeds[0].title, "[m/r] PR #7 merged: Add Discord");
  });

  test("non-http links are dropped and huge text is cut to Discord's limits", () => {
    const msg = renderDiscordMessage("github.issues", {
      provider: "github", action: "opened",
      data: { issue: { number: 1, title: "x".repeat(1000), body: "y".repeat(10_000), html_url: "javascript:alert(1)" } },
    }, at);
    const e = msg.embeds[0];
    assert.equal(e.url, undefined);
    assert.ok(Array.from(e.title).length <= 256);
    assert.ok(Array.from(e.description!).length <= 2000);
  });

  test("Stripe amounts are formatted from minor units", () => {
    assert.equal(formatMoney(1999, "usd"), "$19.99");
    assert.equal(formatMoney(500, "jpy"), "¥500");
    const msg = renderDiscordMessage("stripe.payment_intent.succeeded", {
      provider: "stripe", livemode: false,
      data: { data: { object: { amount: 1999, currency: "usd", receipt_email: "a@b.co" } } },
    }, at);
    assert.match(msg.embeds[0].description!, /\$19\.99/);
    assert.match(msg.embeds[0].description!, /test mode/);
  });

  test("any other event shows its JSON, and can't break out of the code block", () => {
    const msg = renderDiscordMessage("order.paid", { note: "```@here```" }, at);
    const d = msg.embeds[0].description!;
    assert.ok(d.startsWith("```json\n") && d.endsWith("\n```"));
    assert.equal(d.split("```").length, 3);
  });

  test("only real Discord webhook URLs count", () => {
    assert.ok(isDiscordWebhookUrl(new URL("https://discord.com/api/webhooks/123/abc-DEF_9")));
    assert.ok(!isDiscordWebhookUrl(new URL("https://discord.com.evil.io/api/webhooks/1/a")));
    assert.ok(!isDiscordWebhookUrl(new URL("http://discord.com/api/webhooks/1/a")));
    assert.ok(!isDiscordWebhookUrl(new URL("https://discord.com/channels/1/2")));
  });
});

// ---------- against Postgres ----------

let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;
let apiKey: string;
const publicDns = async () => [{ address: "162.159.135.232", family: 4 }];

before(async () => {
  pool = await createTestDatabase();
  app = await buildApp({ pool, cipher: testCipher, resolve: publicDns });
});

after(async () => {
  await app.close();
  await pool.end();
});

beforeEach(async () => {
  await resetTables(pool);
  ({ key: apiKey } = await createApiKey(pool, "test"));
});

const auth = () => ({ authorization: `Bearer ${apiKey}` });

async function createEndpoint(body: object) {
  return app.inject({ method: "POST", url: "/endpoints", headers: auth(), payload: body });
}

describe("POST /inbound/:id", () => {
  test("GitHub: a signed delivery is accepted without an API key and fans out", async () => {
    await createEndpoint({ url: "https://example.com/hook", event_types: ["github.ping"] });
    await createEndpoint({ url: "https://example.com/other", event_types: ["order.paid"] });
    const src = await app.inject({ method: "POST", url: "/sources", headers: auth(), payload: { kind: "github", name: "my repos" } });
    assert.equal(src.statusCode, 201);
    const { secret, inbound_path } = src.json();
    assert.ok(secret.length >= 40);

    const body = JSON.stringify({ zen: "Keep it simple.", repository: { full_name: "m/r" } });
    const delivery = randomUUID();
    const res = await app.inject({ method: "POST", url: inbound_path, headers: githubHeaders(body, secret, "ping", delivery), payload: body });
    assert.equal(res.statusCode, 202, res.body);
    assert.equal(res.json().type, "github.ping");
    assert.equal(res.json().deliveries_created, 1);

    const { rows } = await pool.query(`SELECT type, payload, source_id FROM events`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.data.zen, "Keep it simple.");
    assert.equal(rows[0].payload.source.name, "my repos");
    assert.equal(rows[0].source_id, inbound_path.split("/")[2]);

    // GitHub retries and "Redeliver" reuse the delivery id: no second event.
    const again = await app.inject({ method: "POST", url: inbound_path, headers: githubHeaders(body, secret, "ping", delivery), payload: body });
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().duplicate, true);
    const { rows: n } = await pool.query(`SELECT count(*)::int AS n FROM events`);
    assert.equal(n[0].n, 1);
  });

  test("a bad signature writes nothing", async () => {
    const src = await app.inject({ method: "POST", url: "/sources", headers: auth(), payload: { kind: "github", name: "r" } });
    const body = JSON.stringify({ a: 1 });
    const res = await app.inject({ method: "POST", url: src.json().inbound_path, headers: githubHeaders(body, "not-the-secret-123"), payload: body });
    assert.equal(res.statusCode, 401);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM events`);
    assert.equal(rows[0].n, 0);
  });

  test("Stripe: needs its whsec_ secret, which is never echoed back", async () => {
    const missing = await app.inject({ method: "POST", url: "/sources", headers: auth(), payload: { kind: "stripe", name: "shop" } });
    assert.equal(missing.statusCode, 400);
    const src = await app.inject({ method: "POST", url: "/sources", headers: auth(), payload: { kind: "stripe", name: "shop", secret: STRIPE_SECRET } });
    assert.equal(src.statusCode, 201);
    assert.equal(src.json().secret, undefined);

    const body = JSON.stringify({ id: "evt_9", type: "checkout.session.completed", data: { object: {} } });
    const res = await app.inject({
      method: "POST", url: src.json().inbound_path,
      headers: { "stripe-signature": stripeHeader(body, STRIPE_SECRET), "content-type": "application/json" },
      payload: body,
    });
    assert.equal(res.statusCode, 202, res.body);
    assert.equal(res.json().type, "stripe.checkout.session.completed");
  });

  test("unknown sources 404, and the management API still needs a key", async () => {
    const res = await app.inject({ method: "POST", url: `/inbound/${randomUUID()}`, payload: "{}", headers: { "content-type": "application/json" } });
    assert.equal(res.statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: "/sources" })).statusCode, 401);
    const listed = await app.inject({ method: "GET", url: "/sources", headers: auth() });
    assert.equal(listed.statusCode, 200);
  });
});

describe("endpoint options", () => {
  test("format discord only takes a Discord webhook URL", async () => {
    const bad = await createEndpoint({ url: "https://example.com/hook", format: "discord" });
    assert.equal(bad.statusCode, 400);
    const good = await createEndpoint({ url: "https://discord.com/api/webhooks/123/abc", format: "discord", max_attempts: 5 });
    assert.equal(good.statusCode, 201, good.body);
    assert.equal(good.json().format, "discord");
    assert.equal(good.json().max_attempts, 5);
  });

  test("demo endpoints never get normal fan-out", async () => {
    await pool.query(
      `INSERT INTO endpoints (url, demo_slot) VALUES ('https://example.com/demo', 'ok')`
    );
    const res = await app.inject({ method: "POST", url: "/events", headers: auth(), payload: { type: "order.paid", payload: {} } });
    assert.equal(res.json().deliveries_created, 0);
  });
});

describe("worker", () => {
  async function endpointWithDelivery(url: string, extra: { format?: string; max_attempts?: number }) {
    const id = randomUUID();
    const { encrypted, keyVersion } = testCipher.encrypt("whsec_" + Buffer.alloc(32, 1).toString("base64"), id);
    await pool.query(
      `WITH ep AS (
         INSERT INTO endpoints (id, url, format, max_attempts) VALUES ($1, $2, $3, $4) RETURNING id
       ), s AS (
         INSERT INTO endpoint_secrets (endpoint_id, secret_encrypted, secret_key_version) SELECT id, $5, $6 FROM ep
       ), ev AS (
         INSERT INTO events (type, payload) VALUES ('github.push', $7) RETURNING id
       )
       INSERT INTO deliveries (event_id, endpoint_id) SELECT ev.id, ep.id FROM ev, ep`,
      [id, url, extra.format ?? "standard", extra.max_attempts ?? null, encrypted, keyVersion,
        { provider: "github", repository: "m/r", data: { ref: "refs/heads/main", commits: [] } }]
    );
  }

  test("a discord endpoint receives a Discord message, not the envelope", async () => {
    const receiver = await startReceiver();
    try {
      await endpointWithDelivery(receiver.url, { format: "discord" });
      const worker = new DeliveryWorker(pool, workerConfig({ leaseMs: 2000, requestTimeoutMs: 1000 }), {
        egressPolicy: localPolicy(receiver.url), cipher: testCipher, log: () => {},
      });
      assert.equal(await worker.tick(), 1);
      await worker.stop();
      const body = JSON.parse(receiver.received[0].body);
      assert.equal(body.username, "Dispatchly");
      assert.equal(body.embeds[0].title, "[m/r] 0 new commits to main");
      assert.equal(body.type, undefined);
    } finally {
      await receiver.close();
    }
  });

  test("an endpoint's max_attempts overrides the worker default", async () => {
    const receiver = await startReceiver();
    receiver.respond((_r, res) => res.writeHead(500).end());
    try {
      await endpointWithDelivery(receiver.url, { max_attempts: 1 });
      const worker = new DeliveryWorker(pool, workerConfig({ leaseMs: 2000, requestTimeoutMs: 1000, maxAttempts: 10 }), {
        egressPolicy: localPolicy(receiver.url), cipher: testCipher, log: () => {},
      });
      await worker.tick();
      await worker.stop();
      const { rows } = await pool.query(`SELECT status, attempts FROM deliveries`);
      assert.deepEqual(rows[0], { status: "dead", attempts: 1 });
    } finally {
      await receiver.close();
    }
  });
});
