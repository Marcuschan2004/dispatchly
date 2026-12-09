import { createHash } from "node:crypto";

// The /demo page. Like the landing page, it is a constant: inline style and
// script are allowed by hash, so the Content-Security-Policy stays strict,
// and every value from the API is written with textContent, never as HTML.

const STYLE = `
:root {
  --bg: #0d1117; --panel: #161b22; --line: #30363d; --text: #e6edf3;
  --muted: #8b949e; --accent: #58a6ff; --ok: #3fb950; --bad: #f85149; --warn: #d29922;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text);
  font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }
main { max-width: 980px; margin: 0 auto; padding: 48px 24px 40px; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
h1 { font-size: 34px; margin: 0; letter-spacing: -0.02em; }
h1 span { color: var(--accent); }
.lede { color: var(--muted); font-size: 18px; max-width: 720px; margin: 14px 0 26px; }
.bar { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; margin-bottom: 26px; }
button { font: 600 15px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; cursor: pointer;
  background: var(--accent); color: #0d1117; border: 0; border-radius: 8px; padding: 11px 20px; }
button:disabled { opacity: 0.5; cursor: default; }
button.ghost { background: transparent; color: var(--accent); border: 1px solid var(--accent); padding: 6px 12px; font-size: 13px; }
.meta { font: 13px var(--mono); color: var(--muted); }
.cols { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 16px; min-height: 230px; }
.card h3 { margin: 0; font-size: 16px; }
.head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
li.replayed { color: var(--accent); font-size: 12px; text-align: center; }
.card .rule { color: var(--muted); font-size: 13px; margin: 2px 0 12px; }
.pill { display: inline-block; font: 600 12px var(--mono); border-radius: 999px; padding: 2px 10px;
  border: 1px solid var(--line); color: var(--muted); }
.pill.delivered { color: var(--ok); border-color: var(--ok); }
.pill.dead { color: var(--bad); border-color: var(--bad); }
.pill.pending { color: var(--warn); border-color: var(--warn); }
ol { list-style: none; padding: 0; margin: 12px 0 0; font: 13px/1.5 var(--mono); }
li { padding: 6px 0; border-top: 1px solid var(--line); }
.code-ok { color: var(--ok); } .code-bad { color: var(--bad); } .code-warn { color: var(--warn); }
.note { color: var(--muted); font-size: 12px; }
.next { margin-top: 10px; font: 13px var(--mono); color: var(--warn); }
.dead { margin-top: 10px; font-size: 13px; color: var(--bad); }
.dead button { margin-top: 8px; }
.empty { color: var(--muted); font-size: 14px; }
.how { margin-top: 36px; color: var(--muted); font-size: 14px; }
.how li { border: 0; padding: 3px 0; font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; list-style: disc; margin-left: 18px; }
.how ol, .how ul { padding: 0; }
.err { color: var(--bad); font-size: 14px; }
footer { margin-top: 40px; padding-top: 18px; border-top: 1px solid var(--line); color: var(--muted); font-size: 13px; }
@media (max-width: 760px) { .cols { grid-template-columns: 1fr; } .card { min-height: 0; } }
`;

const SCRIPT = `
(() => {
  const RULES = {
    ok: "Answers 200.",
    flaky: "Answers 503 twice, then 200.",
    down: "Answers 500 three times. Dead-letters, then recovers on replay.",
  };
  const NAMES = { ok: "Healthy receiver", flaky: "Flaky receiver", down: "Down receiver" };
  const send = document.getElementById("send");
  const meta = document.getElementById("meta");
  const err = document.getElementById("err");
  let eventId = null, timer = null, sentAt = 0, skew = 0;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function codeClass(code) {
    if (code === null) return "code-bad";
    if (code >= 200 && code < 300) return "code-ok";
    return code === 503 || code === 429 ? "code-warn" : "code-bad";
  }

  function verified(response) {
    try { return JSON.parse(response).verified === true; } catch { return false; }
  }

  function renderCard(d) {
    const card = document.getElementById("card-" + d.slot);
    card.replaceChildren();
    const head = el("div", "head");
    head.append(el("h3", "", NAMES[d.slot]), el("span", "pill " + d.status, d.status));
    card.append(head, el("p", "rule", RULES[d.slot]));
    const list = el("ol");
    let prev = 0;
    for (const a of d.log) {
      // Replay resets the attempt count, so a lower number marks a replay.
      if (a.attempt <= prev) list.append(el("li", "replayed", "replayed from the dead-letter queue"));
      prev = a.attempt;
      const li = el("li");
      const code = a.status_code === null ? (a.outcome ? "ERR" : "…") : String(a.status_code);
      li.append(el("span", "", "#" + a.attempt + "  "), el("span", codeClass(a.status_code), code));
      if (a.duration_ms !== null) li.append(el("span", "", "  " + a.duration_ms + " ms"));
      if (a.outcome) li.append(el("span", "note", "  " + a.outcome.replace("_", " ")));
      if (a.response && verified(a.response)) li.append(el("div", "note", "signature verified ✓"));
      else if (a.error && a.status_code === null) li.append(el("div", "note", a.error));
      list.append(li);
    }
    if (d.log.length === 0) list.append(el("li", "note", "queued…"));
    card.append(list);
    if (d.status === "pending" && !d.in_flight && d.log.length > 0) {
      const ms = Date.parse(d.next_attempt_at) - (Date.now() + skew);
      card.append(el("div", "next", ms > 0 ? "retry " + (d.attempts + 1) + " of " + d.max_attempts + " in " + (ms / 1000).toFixed(1) + " s (backoff with jitter)" : "retrying now…"));
    }
    if (d.status === "dead") {
      const box = el("div", "dead", "Dead-lettered after " + d.attempts + " attempts. Nothing is lost: the row stays in the dead-letter queue until it's replayed.");
      const btn = el("button", "ghost", "Replay from the dead-letter queue");
      btn.addEventListener("click", () => replay(d.id, btn));
      box.append(el("br"), btn);
      card.append(box);
    }
  }

  async function poll() {
    clearTimeout(timer);
    if (!eventId) return;
    try {
      const res = await fetch("/demo/events/" + eventId, { cache: "no-store" });
      if (!res.ok) throw new Error("status " + res.status);
      const data = await res.json();
      skew = Date.parse(data.now) - Date.now();
      data.deliveries.forEach(renderCard);
      const pending = data.deliveries.some((d) => d.status === "pending");
      const secs = ((Date.now() - sentAt) / 1000).toFixed(1);
      meta.textContent = "event " + eventId.slice(0, 8) + "… · " + secs + " s since send" + (pending ? "" : " · settled");
      if (pending) timer = setTimeout(poll, 700);
      else send.disabled = false;
    } catch (e) {
      err.textContent = "Lost contact with the API (" + e.message + "). Retrying…";
      timer = setTimeout(poll, 2000);
      return;
    }
    err.textContent = "";
  }

  async function replay(id, btn) {
    btn.disabled = true;
    const res = await fetch("/demo/deliveries/" + id + "/replay", { method: "POST" });
    if (res.status === 429) err.textContent = "Rate limited. Try again in a minute.";
    poll();
  }

  send.addEventListener("click", async () => {
    send.disabled = true;
    err.textContent = "";
    meta.textContent = "sending…";
    try {
      const res = await fetch("/demo/events", { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "status " + res.status);
      eventId = body.event_id;
      sentAt = Date.now();
      poll();
    } catch (e) {
      err.textContent = e.message;
      meta.textContent = "";
      send.disabled = false;
    }
  });
})();
`;

const REPO = "https://github.com/Marcuschan2004/dispatchly";

export const DEMO_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dispatchly · live delivery demo</title>
<meta name="description" content="Send a real webhook and watch Dispatchly deliver, retry and dead-letter it live.">
<style>${STYLE}</style>
</head>
<body>
<main>
  <h1>Dispatch<span>ly</span> live demo</h1>
  <p class="lede">Send one real event. Dispatchly fans it out to three receivers on this server, signs every
  request, and handles each failure the way it would in production: retry with backoff, then the
  dead-letter queue, then replay. Nothing on this page is simulated.</p>

  <div class="bar">
    <button id="send">Send an event</button>
    <span class="meta" id="meta"></span>
  </div>
  <p class="err" id="err" role="alert"></p>

  <div class="cols">
    <div class="card" id="card-ok"><h3>Healthy receiver</h3><p class="rule">Answers 200.</p><p class="empty">Waiting for an event.</p></div>
    <div class="card" id="card-flaky"><h3>Flaky receiver</h3><p class="rule">Answers 503 twice, then 200.</p><p class="empty">Waiting for an event.</p></div>
    <div class="card" id="card-down"><h3>Down receiver</h3><p class="rule">Answers 500 three times. Dead-letters, then recovers on replay.</p><p class="empty">Waiting for an event.</p></div>
  </div>

  <div class="how">
    <h3>What just happened</h3>
    <ul>
      <li>The event and one delivery row per receiver were written in a single Postgres transaction.</li>
      <li>A worker claimed each row with <code>FOR UPDATE SKIP LOCKED</code> and a lease, then sent it over an
      SSRF-checked connection with a Standard Webhooks HMAC signature. Each receiver checked that signature before answering.</li>
      <li>Failures were rescheduled with exponential backoff and full jitter. The demo receivers use a 2 s base and a
      3 to 4 attempt budget so it plays out in seconds; real endpoints default to 30 s and 15 attempts.</li>
      <li>Replay puts the dead row back in the queue with the same <code>webhook-id</code>, so a receiver can dedupe it.</li>
    </ul>
  </div>

  <footer><a href="/">Back to Dispatchly</a> · <a href="${REPO}">Source on GitHub</a> ·
  Free tier, so the first click after a quiet spell can take a few seconds while the database wakes up.</footer>
</main>
<script>${SCRIPT}</script>
</body>
</html>`;

function sha256(s: string): string {
  return `'sha256-${createHash("sha256").update(s).digest("base64")}'`;
}

export const DEMO_CSP = [
  "default-src 'none'",
  `style-src ${sha256(STYLE)}`,
  `script-src ${sha256(SCRIPT)}`,
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
