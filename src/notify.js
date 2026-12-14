// Alerts to a webhook (Discord, or anything that takes a JSON POST). Messages are collected and sent together once a
// minute, so a "search all missing" that refuses 300 NZBs gives one message, not 300.

const DISCORD = /^https:\/\/(?:[a-z]+\.)?discord(?:app)?\.com\/api\/webhooks\//i;
const MAX_LINES = 20;

export class Notifier {
  constructor({ url, log = () => {}, flushMs = 60_000, fetchFn = fetch }) {
    Object.assign(this, { url, log, flushMs, fetchFn });
    this.pending = [];
    this.timer = null;
  }

  get enabled() {
    return Boolean(this.url);
  }

  /** kind: rejected | expired | upstream-down | upstream-up | held-high | media-check; text: one line for people. */
  push(kind, text) {
    if (!this.enabled) return;
    this.pending.push({ kind, text, at: Date.now() });
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush().catch(() => {}), this.flushMs);
      this.timer.unref?.();
    }
  }

  async flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending.length || !this.enabled) return;
    const events = this.pending.splice(0);
    const lines = events.slice(0, MAX_LINES).map((e) => `- ${e.text}`);
    if (events.length > MAX_LINES) lines.push(`- ... and ${events.length - MAX_LINES} more`);
    const content = `**Throttlearr**\n${lines.join("\n")}`.slice(0, 1990);
    // Discord refuses fields it does not know; everything else gets the text plus the events as data.
    const body = DISCORD.test(this.url) ? { content } : { content, text: content, events };
    try {
      const res = await this.fetchFn(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
      if (!res.ok) this.log("webhook", `HTTP ${res.status}`);
    } catch (err) {
      this.log("webhook", err.message); // an alert that cannot be sent is logged, never retried in a loop
    }
  }
}
