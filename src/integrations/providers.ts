import { createHmac, timingSafeEqual } from "node:crypto";

// Inbound provider webhooks: verify the provider's signature on the raw
// body, then turn the request into a Dispatchly event.
//
// Every provider signs differently, and every one of them signs the exact
// bytes it sent. That is why /inbound reads the body as a Buffer and never
// lets Fastify parse it first: JSON.parse + JSON.stringify can reorder keys
// or change whitespace, and then no signature matches.

export type SourceKind = "github" | "stripe";

export interface SourceInfo {
  id: string;
  kind: SourceKind;
  name: string;
}

export interface InboundEvent {
  type: string;
  // Scoped per provider ("github:<delivery id>"), so the provider's own
  // retries and redeliveries collapse into one event.
  idempotencyKey: string;
  payload: Record<string, unknown>;
}

export class InboundError extends Error {
  override name = "InboundError";
  constructor(
    readonly statusCode: number,
    message: string
  ) {
    super(message);
  }
}

type Headers = Record<string, string | string[] | undefined>;

function header(headers: Headers, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function hmacHex(secret: string, ...parts: (string | Buffer)[]): Buffer {
  const mac = createHmac("sha256", secret);
  for (const part of parts) mac.update(part);
  return mac.digest();
}

// Compares a hex signature from a header with the expected digest in
// constant time. A header that isn't valid hex of the right length is just a
// mismatch, not an exception.
function hexMatches(candidate: string, expected: Buffer): boolean {
  if (!/^[0-9a-f]+$/i.test(candidate)) return false;
  const sig = Buffer.from(candidate, "hex");
  return sig.length === expected.length && timingSafeEqual(sig, expected);
}

function parseJsonObject(body: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    throw new InboundError(400, "body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new InboundError(400, "body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const obj = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

// GitHub: X-Hub-Signature-256 = "sha256=" + hex(HMAC-SHA256(secret, body)).
// https://docs.github.com/webhooks/using-webhooks/validating-webhook-deliveries
//
// GitHub's signature has no timestamp, so on its own it doesn't stop a
// captured request being sent again later. X-GitHub-Delivery does: it is
// inside the idempotency key, so a replayed request is a duplicate and
// creates nothing. (Redeliveries from GitHub's UI keep the same id too.)
export function verifyGitHub(
  headers: Headers,
  body: Buffer,
  secret: string
): InboundEvent {
  const signature = header(headers, "x-hub-signature-256");
  const event = header(headers, "x-github-event");
  const delivery = header(headers, "x-github-delivery");
  if (!signature || !event || !delivery) {
    throw new InboundError(400, "missing X-Hub-Signature-256, X-GitHub-Event or X-GitHub-Delivery");
  }
  if (!signature.startsWith("sha256=") || !hexMatches(signature.slice(7), hmacHex(secret, body))) {
    throw new InboundError(401, "signature does not match");
  }
  if (!/^[\w-]{1,100}$/.test(event) || !/^[\w-]{1,100}$/.test(delivery)) {
    throw new InboundError(400, "malformed X-GitHub-Event or X-GitHub-Delivery");
  }

  const data = parseJsonObject(body);
  return {
    type: `github.${event}`,
    idempotencyKey: `github:${delivery}`,
    payload: {
      provider: "github",
      provider_event_id: delivery,
      action: str(data.action),
      repository: str(obj(data.repository).full_name),
      sender: str(obj(data.sender).login),
      data,
    },
  };
}

// Stripe: Stripe-Signature = "t=<unix>,v1=<hex>[,v1=<hex>...]", where
// v1 = hex(HMAC-SHA256(secret, "<t>.<body>")). The secret is the whsec_
// string itself, used as-is (unlike Standard Webhooks, it is not base64
// decoded). Several v1 entries appear while a secret is being rolled.
// https://docs.stripe.com/webhooks#verify-manually
export const STRIPE_TOLERANCE_SEC = 300;

export function verifyStripe(
  headers: Headers,
  body: Buffer,
  secret: string,
  opts: { now?: number } = {}
): InboundEvent {
  const signature = header(headers, "stripe-signature");
  if (!signature) throw new InboundError(400, "missing Stripe-Signature");

  let timestamp: string | null = null;
  const v1: string[] = [];
  for (const part of signature.split(",")) {
    const [key, value] = part.split("=", 2);
    if (key === "t") timestamp = value ?? null;
    else if (key === "v1" && value) v1.push(value);
  }
  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || v1.length === 0) {
    throw new InboundError(400, "malformed Stripe-Signature");
  }

  // Signature before the clock: until the HMAC checks out, the timestamp is
  // text an attacker chose.
  const expected = hmacHex(secret, `${timestamp}.`, body);
  if (!v1.some((sig) => hexMatches(sig, expected))) {
    throw new InboundError(401, "signature does not match");
  }
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > STRIPE_TOLERANCE_SEC) {
    throw new InboundError(401, "Stripe-Signature timestamp is outside the 5 minute window");
  }

  const data = parseJsonObject(body);
  const id = str(data.id);
  const type = str(data.type);
  if (!id || !type || !/^[\w.-]{1,200}$/.test(id) || !/^[\w.]{1,200}$/.test(type)) {
    throw new InboundError(400, "body is not a Stripe event (missing id or type)");
  }
  return {
    type: `stripe.${type}`,
    idempotencyKey: `stripe:${id}`,
    payload: {
      provider: "stripe",
      provider_event_id: id,
      livemode: data.livemode === true,
      data,
    },
  };
}

export function verifyInbound(
  kind: SourceKind,
  headers: Headers,
  body: Buffer,
  secret: string
): InboundEvent {
  return kind === "github" ? verifyGitHub(headers, body, secret) : verifyStripe(headers, body, secret);
}
