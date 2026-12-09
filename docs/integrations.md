# Integrations: GitHub and Stripe in, Discord out

Dispatchly can take webhooks from providers and deliver to a Discord channel,
so it runs on real traffic instead of hand-made test events. Everything below
uses the normal API with a key (`npm run api-key -- create admin`), shown here
as `$KEY`, against the live service at `$DISPATCHLY`
(`https://dispatchly-5yii.onrender.com`).

```
GitHub ─push / PR / CI─▶ POST /inbound/:id ─verify X-Hub-Signature-256─▶ ingest
Stripe ─events────────▶ POST /inbound/:id ─verify Stripe-Signature────▶ ingest
ingest ─one transaction: event + delivery rows──▶ Postgres queue ─worker─▶ Discord
```

## 1. A Discord channel as an endpoint

In Discord: channel settings → Integrations → Webhooks → New Webhook → Copy
Webhook URL. Then register it with `format: "discord"`:

```sh
curl -s $DISPATCHLY/endpoints -H "authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{
    "url": "https://discord.com/api/webhooks/123/abc",
    "format": "discord",
    "event_types": ["github.push", "github.pull_request", "github.workflow_run",
                    "github.issues", "github.release", "github.star", "github.ping"]
  }'
```

Only real Discord webhook URLs are accepted for this format. The message
rendering is in `src/integrations/discord.ts`:

| Event | Message |
| --- | --- |
| `github.push` | `[repo] 3 new commits to main`, up to 5 commits with short SHAs, linked to the compare view |
| `github.pull_request` | `PR #12 opened / merged / closed: title`, colored by outcome |
| `github.workflow_run` | `CI passed on main` or `CI failure on main` when a run completes |
| `github.issues`, `release`, `star`, `ping` | One line each |
| `stripe.*` | Event type, formatted amount, customer email, failure reason, test mode flag |
| anything else | The event type and its JSON in a code block |

Mentions are turned off (`allowed_mentions: {parse: []}`), so `@everyone` in a
commit message is printed, not pinged. Fields are cut to Discord's limits so a
huge PR body can't turn into a 400 that retries until it dead-letters.
Discord's 429s carry `Retry-After`, which the worker already honors.

The Discord URL contains the webhook's token. `GET /endpoints` returns it
(behind the API key), the same as any endpoint URL.

## 2. GitHub as a source

```sh
curl -s $DISPATCHLY/sources -H "authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{"kind": "github", "name": "my repos"}'
# → {"id": "...", "inbound_path": "/inbound/<id>", "secret": "<shown once>"}
```

In the repo on GitHub: Settings → Webhooks → Add webhook.

- Payload URL: `$DISPATCHLY/inbound/<id>`
- Content type: **application/json** (the form-encoded option is refused)
- Secret: the `secret` from above
- Events: "Let me select individual events" → Pushes, Pull requests,
  Workflow runs, Issues, Releases, Stars (or "Send me everything")

GitHub sends a `ping` right away. With the Discord endpoint above
subscribed to `github.ping`, the channel shows "webhook connected to
Dispatchly". One source can serve many repos: add the same URL and secret
to each.

Events are named `github.<X-GitHub-Event>`. The payload keeps GitHub's whole
body under `data`, plus `repository`, `sender`, `action` and `source` at the
top for quick filtering.

## 3. Stripe as a source

In Stripe: Developers → Webhooks → Add endpoint, URL
`$DISPATCHLY/inbound/<id>` (create the source first with any name and the
secret from the next step, or create it after). Stripe shows a signing secret
`whsec_...`; give it to Dispatchly:

```sh
curl -s $DISPATCHLY/sources -H "authorization: Bearer $KEY" \
  -H 'content-type: application/json' \
  -d '{"kind": "stripe", "name": "shop (test mode)", "secret": "whsec_..."}'
```

Events are named `stripe.<type>`, e.g. `stripe.payment_intent.succeeded`.
Test mode works the same way and is free.

## How verification works

| | GitHub | Stripe |
| --- | --- | --- |
| Header | `X-Hub-Signature-256: sha256=<hex>` | `Stripe-Signature: t=<unix>,v1=<hex>` |
| Signed content | the raw body | `<t>.<raw body>` |
| Key | the secret as typed | the `whsec_` string as is |
| Freshness | none in the signature; delivery id dedupe | ±5 minutes on `t` |
| Idempotency key | `<source>:github:<X-GitHub-Delivery>` | `<source>:stripe:<event id>` |

Both compare in constant time and check the signature before trusting any
other field. `/inbound` reads the body as raw bytes: parsing and
re-serializing JSON changes key order or whitespace, and then no signature
matches. A request that fails verification writes nothing.

A provider resending an event it already sent (GitHub's "Redeliver", Stripe's
retries) gets a 200 and creates nothing new, so the provider stops retrying
and Discord doesn't get the message twice.

## The live demo

`/demo` (on when `DEMO_PUBLIC_URL` is set) creates three endpoints that
point back at this server's own receivers: one healthy, one that answers 503
twice, one that answers 500 until its delivery is replayed. They verify each
signature, have fast retry policies (2 s backoff base, 3 or 4 attempts), get
only demo events, and the public demo routes can read or replay only demo
deliveries. Clicks are rate limited (60 a minute in total, 10 per address).
