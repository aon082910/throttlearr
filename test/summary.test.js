import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { weeklySummary, weekText } from "../src/summary.js";
import { Store } from "../src/store.js";

test("weekly summary: Sunday 09:00, once a week, to the event log and the webhook", () => {
  const store = new Store(mkdtempSync(join(tmpdir(), "thr-sum-")));
  const sunday9 = new Date(2026, 11, 6, 9, 5);
  for (let i = 0; i < 3; i++) store.event(null, "released", "x", sunday9.getTime() - 3600_000);
  store.event(null, "rejected", "x", sunday9.getTime() - 3600_000);
  store.event(null, "released", "old", sunday9.getTime() - 9 * 86_400_000);
  const pushed = [];
  const report = { last: () => ({ indexers: [{ name: "Square Eyed", grabs: 759, bad: 46 }, { name: "Tiny", grabs: 5, bad: 80 }, { name: "NZBgeek", grabs: 3843, bad: 5 }] }) };
  const args = { cfg: { weeklySummary: true }, store, notify: { push: (k, t) => pushed.push(t) }, report, backlog: { last: () => null } };
  assert.equal(weeklySummary({ ...args, now: new Date(2026, 11, 5, 9, 5) }), null, "Saturday");
  const text = weeklySummary({ ...args, now: sunday9 });
  assert.match(text, /^Week: 3 sent, 1 refused/);
  assert.match(text, /Worst indexers \(30 days\): Square Eyed 46% bad of 759, NZBgeek 5% bad of 3843\./, "few grabs left out");
  assert.equal(pushed.length, 1);
  assert.equal(weeklySummary({ ...args, now: new Date(2026, 11, 6, 9, 45) }), null, "once");
  assert.ok(weeklySummary({ ...args, now: new Date(2026, 11, 13, 9, 5) }), "next week");
  assert.equal(weeklySummary({ ...args, cfg: { weeklySummary: false }, now: new Date(2026, 11, 20, 9, 5) }), null);
  store.close();
});

test("weekly summary text includes the backlog scan when there is one", () => {
  const t = weekText({ counts: {}, report: null, backlog: { total: 11600, counts: { language: 2, missing: 1, duplicate: 80, haveFile: 1400 } } });
  assert.match(t, /Backlog scan: 11600 jobs in SABnzbd; removable 2 language, 1 missing articles, 80 duplicates, 1400 already have a file\./);
});
