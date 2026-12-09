// Renders an event as a Discord message, for endpoints with format
// 'discord'. The endpoint URL is a Discord channel webhook; the worker POSTs
// this body to it instead of the Standard Webhooks envelope, and everything
// else (leases, retries, Retry-After on Discord's 429s, dead letters, replay)
// works exactly as it does for any other endpoint.
//
// Event text comes from whoever triggered the event (commit messages, PR
// titles), so two rules hold for everything in here:
// - allowed_mentions is empty, so "@everyone" in a commit message is printed,
//   never pinged.
// - every field is cut to Discord's limits, so a huge PR body can't turn the
//   delivery into a 400 that retries until it dead-letters.

export interface DiscordMessage {
  username: string;
  allowed_mentions: { parse: never[] };
  embeds: DiscordEmbed[];
}

interface DiscordEmbed {
  title: string;
  url?: string;
  description?: string;
  color: number;
  timestamp: string;
  footer: { text: string };
  author?: { name: string };
}

// Discord's limits (https://discord.com/developers/docs/resources/message#embed-object-embed-limits).
const TITLE_MAX = 256;
const DESCRIPTION_MAX = 2000; // the real cap is 4096; shorter reads better in a channel
const URL_MAX = 2000;

const COLOR = {
  neutral: 0x58a6ff,
  good: 0x3fb950,
  bad: 0xf85149,
  merged: 0xa371f7,
  warn: 0xd29922,
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null ? (v as Obj) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function truncate(s: string, max: number): string {
  // By code point, so an emoji is never cut in half.
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max - 1).join("") + "…";
}

// Only http(s) links reach Discord; anything else is dropped.
function safeUrl(v: unknown): string | undefined {
  const s = str(v);
  if (!/^https?:\/\//i.test(s) || s.length > URL_MAX) return undefined;
  return s;
}

const firstLine = (s: string) => s.split("\n", 1)[0];

interface Rendered {
  title: string;
  url?: string;
  description?: string;
  color: number;
  author?: string;
}

function renderGitHub(event: string, p: Obj): Rendered {
  const data = obj(p.data);
  const repo = str(p.repository) || str(obj(data.repository).full_name) || "GitHub";
  const action = str(p.action);
  const sender = str(p.sender) || undefined;
  const tag = `[${repo}]`;

  switch (event) {
    case "ping":
      return {
        title: `${tag} webhook connected to Dispatchly`,
        description: str(data.zen) ? `_${str(data.zen)}_` : undefined,
        color: COLOR.good,
        author: sender,
      };
    case "push": {
      const branch = str(data.ref).replace(/^refs\/(heads|tags)\//, "");
      const commits = Array.isArray(data.commits) ? data.commits.map(obj) : [];
      if (data.deleted === true) {
        return { title: `${tag} ${branch} deleted`, color: COLOR.warn, author: sender };
      }
      const lines = commits.slice(0, 5).map((c) => {
        const sha = str(c.id).slice(0, 7);
        const who = str(obj(c.author).username) || str(obj(c.author).name);
        return `\`${sha}\` ${truncate(firstLine(str(c.message)), 80)}${who ? ` · ${who}` : ""}`;
      });
      if (commits.length > 5) lines.push(`…and ${commits.length - 5} more`);
      const n = commits.length;
      return {
        title: `${tag} ${n} new commit${n === 1 ? "" : "s"} to ${branch}`,
        url: safeUrl(data.compare),
        description: lines.join("\n") || undefined,
        color: COLOR.neutral,
        author: sender,
      };
    }
    case "pull_request": {
      const pr = obj(data.pull_request);
      const merged = action === "closed" && pr.merged === true;
      const verb = merged ? "merged" : action.replaceAll("_", " ");
      return {
        title: `${tag} PR #${num(pr.number) ?? "?"} ${verb}: ${str(pr.title)}`,
        url: safeUrl(pr.html_url),
        description: action === "opened" && str(pr.body) ? str(pr.body) : undefined,
        color: merged
          ? COLOR.merged
          : action === "closed"
            ? COLOR.bad
            : action === "opened" || action === "reopened"
              ? COLOR.good
              : COLOR.neutral,
        author: sender,
      };
    }
    case "issues": {
      const issue = obj(data.issue);
      return {
        title: `${tag} issue #${num(issue.number) ?? "?"} ${action}: ${str(issue.title)}`,
        url: safeUrl(issue.html_url),
        description: action === "opened" && str(issue.body) ? str(issue.body) : undefined,
        color: action === "closed" ? COLOR.merged : action === "opened" ? COLOR.good : COLOR.neutral,
        author: sender,
      };
    }
    case "workflow_run": {
      const run = obj(data.workflow_run);
      const conclusion = str(run.conclusion);
      const branch = str(run.head_branch);
      const name = str(run.name) || "workflow";
      if (action === "completed") {
        const ok = conclusion === "success";
        return {
          title: `${tag} ${name} ${ok ? "passed" : conclusion || "finished"} on ${branch}`,
          url: safeUrl(run.html_url),
          description: truncate(firstLine(str(obj(run.head_commit).message)), 200) || undefined,
          color: ok ? COLOR.good : conclusion === "cancelled" || conclusion === "skipped" ? COLOR.warn : COLOR.bad,
          author: sender,
        };
      }
      return {
        title: `${tag} ${name} ${action.replaceAll("_", " ")} on ${branch}`,
        url: safeUrl(run.html_url),
        color: COLOR.neutral,
        author: sender,
      };
    }
    case "release": {
      const release = obj(data.release);
      return {
        title: `${tag} release ${action}: ${str(release.name) || str(release.tag_name)}`,
        url: safeUrl(release.html_url),
        description: str(release.body) || undefined,
        color: COLOR.merged,
        author: sender,
      };
    }
    case "star":
      return {
        title: `${tag} ${action === "deleted" ? "lost a star" : "got a new star"}`,
        url: safeUrl(obj(data.repository).html_url),
        description: `now at ${num(obj(data.repository).stargazers_count) ?? "?"} ★`,
        color: action === "deleted" ? COLOR.warn : COLOR.good,
        author: sender,
      };
    default:
      return {
        title: `${tag} ${event.replaceAll("_", " ")}${action ? ` ${action.replaceAll("_", " ")}` : ""}`,
        url: safeUrl(obj(data.repository).html_url),
        color: COLOR.neutral,
        author: sender,
      };
  }
}

// Zero-decimal currencies are charged in whole units; everything else in
// cents. https://docs.stripe.com/currencies#zero-decimal
const ZERO_DECIMAL = new Set([
  "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf",
]);

export function formatMoney(amount: number, currency: string): string {
  const cur = currency.toLowerCase();
  const value = ZERO_DECIMAL.has(cur) ? amount : amount / 100;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: cur.toUpperCase() }).format(value);
  } catch {
    return `${value} ${cur.toUpperCase()}`;
  }
}

function renderStripe(type: string, p: Obj): Rendered {
  const object = obj(obj(obj(p.data).data).object);
  const amount = num(object.amount_total) ?? num(object.amount) ?? num(object.amount_paid) ?? num(object.amount_due);
  const currency = str(object.currency);
  const lines: string[] = [];
  if (amount !== null && currency) lines.push(`**${formatMoney(amount, currency)}**`);
  const email = str(object.receipt_email) || str(object.customer_email) || str(obj(object.customer_details).email);
  if (email) lines.push(email);
  const failure = str(object.failure_message) || str(obj(object.last_payment_error).message);
  if (failure) lines.push(`Failure: ${failure}`);
  if (p.livemode !== true) lines.push("_test mode_");

  const failed = /fail|declin|dispute|past_due/.test(type);
  const good = /succeeded|paid|completed|created$/.test(type);
  return {
    title: `Stripe: ${type}`,
    description: lines.join("\n") || undefined,
    color: failed ? COLOR.bad : good ? COLOR.good : COLOR.neutral,
  };
}

function renderGeneric(type: string, payload: unknown): Rendered {
  const json = JSON.stringify(payload, null, 2) ?? "null";
  return {
    title: type,
    // The fence can't be broken out of: backticks in the JSON are escaped.
    description: "```json\n" + truncate(json.replaceAll("```", "`​``"), 1500) + "\n```",
    color: COLOR.neutral,
  };
}

export function renderDiscordMessage(
  type: string,
  payload: unknown,
  createdAt: Date
): DiscordMessage {
  const p = obj(payload);
  let r: Rendered;
  if (type.startsWith("github.") && p.provider === "github") {
    r = renderGitHub(type.slice("github.".length), p);
  } else if (type.startsWith("stripe.") && p.provider === "stripe") {
    r = renderStripe(type.slice("stripe.".length), p);
  } else {
    r = renderGeneric(type, payload);
  }

  const sourceName = str(obj(p.source).name);
  const embed: DiscordEmbed = {
    title: truncate(r.title, TITLE_MAX),
    color: r.color,
    timestamp: createdAt.toISOString(),
    footer: { text: truncate(`Dispatchly${sourceName ? ` · ${sourceName}` : ""} · ${type}`, 200) },
  };
  if (r.url) embed.url = r.url;
  if (r.description) embed.description = truncate(r.description, DESCRIPTION_MAX);
  if (r.author) embed.author = { name: truncate(r.author, 256) };
  return { username: "Dispatchly", allowed_mentions: { parse: [] }, embeds: [embed] };
}

// A Discord channel webhook: https://discord.com/api/webhooks/<id>/<token>.
const DISCORD_HOSTS = new Set(["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com"]);

export function isDiscordWebhookUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    DISCORD_HOSTS.has(url.hostname) &&
    /^\/api(\/v\d+)?\/webhooks\/\d+\/[\w-]+\/?$/.test(url.pathname)
  );
}
