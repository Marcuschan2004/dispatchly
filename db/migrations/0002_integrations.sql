-- Real traffic in and out: provider webhooks (GitHub, Stripe) as a source of
-- events, Discord as a delivery format, per-endpoint retry policy, and the
-- endpoints behind the public demo page.

-- How a delivery is rendered. 'standard' is the Standard Webhooks envelope
-- every receiver got before this; 'discord' turns the event into a Discord
-- message, so a Discord channel webhook URL works as an endpoint.
ALTER TABLE endpoints
  ADD COLUMN format TEXT NOT NULL DEFAULT 'standard'
    CHECK (format IN ('standard', 'discord'));

-- Retry policy per endpoint. NULL = the worker's defaults
-- (WORKER_MAX_ATTEMPTS, WORKER_BACKOFF_BASE_MS).
ALTER TABLE endpoints
  ADD COLUMN max_attempts INT CHECK (max_attempts BETWEEN 1 AND 50),
  ADD COLUMN backoff_base_ms INT CHECK (backoff_base_ms BETWEEN 1000 AND 3600000);

-- The three endpoints the public demo delivers to. Demo endpoints never get
-- normal fan-out, and normal endpoints never get demo events.
ALTER TABLE endpoints
  ADD COLUMN demo_slot TEXT UNIQUE CHECK (demo_slot IN ('ok', 'flaky', 'down'));

-- Inbound sources: a provider sending webhooks INTO Dispatchly. Each has the
-- secret the provider signs with, encrypted the same way endpoint secrets
-- are (AES-256-GCM, bound to the source id).
CREATE TABLE sources (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                TEXT NOT NULL CHECK (kind IN ('github', 'stripe')),
  name                TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  secret_encrypted    BYTEA NOT NULL CHECK (octet_length(secret_encrypted) > 28),
  secret_key_version  INT NOT NULL,
  active              BOOLEAN NOT NULL DEFAULT TRUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Where an event came from: NULL for POST /events, the source otherwise.
ALTER TABLE events
  ADD COLUMN source_id UUID REFERENCES sources(id) ON DELETE SET NULL;
