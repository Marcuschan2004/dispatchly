import Fastify from "fastify";
import type pg from "pg";
import { requireApiKey } from "./auth/api-keys.js";
import { deliveryRoutes } from "./routes/deliveries.js";
import { endpointRoutes } from "./routes/endpoints.js";
import { eventRoutes } from "./routes/events.js";
import { sourceRoutes } from "./routes/sources.js";
import { landingRoutes } from "./landing.js";
import { DEMO_PUBLIC_ROUTES, demoConfigFromEnv, demoRoutes, type DemoConfig } from "./demo.js";
import type { Metrics } from "./metrics.js";
import { secretCipherFromEnv, type SecretCipher } from "./security/encryption.js";
import { egressPolicyFromEnv, type EgressPolicy, type Resolver } from "./security/ssrf.js";

export interface AppOptions {
  pool: pg.Pool;
  authDisabled?: boolean;
  logger?: boolean;
  // Called when deliveries become due now: new events and replays. The
  // server wires it to worker.wake() so the worker stops sleeping.
  onDeliveriesCreated?: () => void;
  egressPolicy?: EgressPolicy;
  resolve?: Resolver;
  cipher?: SecretCipher;
  // Serves GET /metrics (behind the API key) when set.
  metrics?: Metrics;
  // The public /demo. Defaults to DEMO_PUBLIC_URL; null turns it off.
  demo?: DemoConfig | null;
  // Behind a proxy (Render), read the client address from X-Forwarded-For.
  // Only the demo's rate limiter uses it.
  trustProxy?: boolean;
}

// Builds the API without listening, so tests can drive it with app.inject().
export async function buildApp(opts: AppOptions) {
  const { pool } = opts;
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: opts.trustProxy ?? false });

  // /inbound/:id is public because providers can't send an API key; it
  // authenticates each request by the provider's signature instead.
  if (!opts.authDisabled) {
    requireApiKey(app, {
      pool,
      public: ["/", "/health", "/livez", "/inbound/:id", ...DEMO_PUBLIC_ROUTES],
    });
  }

  // The front page for anyone who opens the live URL. No database access.
  landingRoutes(app);

  // Liveness for keep-warm pings. It must not touch Postgres: a pinger
  // hitting /health every few minutes would keep Neon from ever scaling to
  // zero. (It is also public, so the API key lookup never runs either.)
  app.get("/livez", async () => ({ ok: true }));

  // Readiness: the process is up and can reach the database.
  app.get("/health", async () => {
    await pool.query("SELECT 1");
    return { ok: true };
  });

  const metrics = opts.metrics;
  if (metrics) {
    // Needs a key like any other route: a scrape queries Postgres, so an
    // anonymous caller must not be able to trigger it or read queue sizes.
    app.get("/metrics", async (_req, reply) => {
      const body = await metrics.registry.metrics();
      return reply.type(metrics.registry.contentType).send(body);
    });
  }

  const cipher = opts.cipher ?? secretCipherFromEnv();
  await app.register(endpointRoutes, {
    pool,
    cipher,
    egressPolicy: opts.egressPolicy ?? egressPolicyFromEnv(),
    resolve: opts.resolve,
  });
  await app.register(eventRoutes, { pool, onDeliveriesCreated: opts.onDeliveriesCreated });
  await app.register(deliveryRoutes, { pool, onDeliveriesDue: opts.onDeliveriesCreated });
  await app.register(sourceRoutes, { pool, cipher, onDeliveriesCreated: opts.onDeliveriesCreated });
  await app.register(demoRoutes, {
    pool,
    cipher,
    config: opts.demo === undefined ? demoConfigFromEnv() : opts.demo,
    onDeliveriesCreated: opts.onDeliveriesCreated,
  });
  return app;
}
