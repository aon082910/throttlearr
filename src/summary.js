// Weekly summary (WEEKLY_SUMMARY): every Sunday in the 09:00 hour, one message about the last 7 days: what was sent,
// refused, replaced and dropped, the worst indexers from the indexer report, and the last backlog scan. It goes to
// the event log and, when WEBHOOK_URL is set, to the webhook.

const DAY = 86_400_000;
const SUMMARY_HOUR = 9;

/** The text, from the week's event counts, the last indexer report and the last backlog scan. */
export function weekText({ counts, report, backlog }) {
  const n = (k) => counts[k] ?? 0;
  const lines = [
    `Week: ${n("released")} sent, ${n("rejected")} refused, ${n("replaced")} replaced, ${n("superseded")} dropped as grabbed again, ${n("expired")} expired.`,
  ];
  const worst = (report?.indexers ?? []).filter((r) => r.grabs >= 20 && r.bad > 0).slice(0, 3);
  if (worst.length) lines.push(`Worst indexers (30 days): ${worst.map((r) => `${r.name} ${r.bad}% bad of ${r.grabs}`).join(", ")}.`);
  if (backlog?.counts) {
    const c = backlog.counts;
    lines.push(`Backlog scan: ${backlog.total} jobs in SABnzbd; removable ${c.language ?? 0} language, ${c.missing ?? 0} missing articles, ${c.duplicate ?? 0} duplicates, ${c.haveFile ?? 0} already have a file.`);
  }
  if (n("speed")) lines.push(`Speed alerts: ${n("speed")}.`);
  return lines.join(" ");
}

/** Sends the summary once a week; call it every few minutes. Returns the text when it sent one. */
export function weeklySummary({ cfg, store, notify, report, backlog, now = new Date() }) {
  if (!cfg.weeklySummary || now.getDay() !== 0 || now.getHours() !== SUMMARY_HOUR) return null;
  if (now.getTime() - Number(store.kvGet("weeklySummaryAt", 0)) < 6 * DAY) return null;
  store.kvSet("weeklySummaryAt", now.getTime());
  const text = weekText({ counts: store.eventCounts(now.getTime() - 7 * DAY), report: report?.last(), backlog: backlog?.last() });
  store.event(null, "summary", text);
  notify?.push("summary", text);
  return text;
}
