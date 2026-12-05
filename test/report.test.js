import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReport, refusalKind, IndexerReport } from "../src/report.js";
import { Store } from "../src/store.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("refusal reasons sort into kinds", () => {
  assert.equal(refusalKind("Name check: Language: the app reads German, no English"), "language");
  assert.equal(refusalKind("Name check: Name says 2026, the app grabbed it for X (2024)"), "name");
  assert.equal(refusalKind("Size: the NZB holds 1.00 GB of the 5.00 GB the indexer listed (incomplete)"), "size");
  assert.equal(refusalKind("Passworded archive"), "nzb");
});

test("indexer report: grabs, failures and refusals per indexer and group; a refusal counts once", () => {
  const g = (downloadId, indexer, group) => ({ app: "radarr", downloadId, indexer, group });
  const grabs = [
    g("a", "Bad (Prowlarr)", "GRP"), g("b", "Bad (Prowlarr)", "GRP"), g("c", "Bad (Prowlarr)", "GRP"), g("d", "Good (Prowlarr)", "OK"),
    g("e", "Good (Prowlarr)", "OK"), g("f", "Good (Prowlarr)", "OK"), g("f", "Good (Prowlarr)", "OK"), // f: a season pack, one grab
  ];
  const failures = [{ downloadId: "A" }, { downloadId: "b" }, { downloadId: "zzz" }]; // a: refused too; zzz: grabbed before
  const refused = new Map([["a", "Name check: Language: German"], ["c", "Size: small"]]);
  const r = buildReport({ grabs, failures, refused });
  const bad = r.indexers.find((x) => x.name === "Bad");
  assert.deepEqual({ grabs: bad.grabs, failed: bad.failed, refused: bad.refused, bad: bad.bad }, { grabs: 3, failed: 1, refused: 2, bad: 100 });
  assert.deepEqual(bad.kinds, { name: 0, language: 1, size: 1, nzb: 0 });
  const good = r.indexers.find((x) => x.name === "Good");
  assert.deepEqual({ grabs: good.grabs, bad: good.bad }, { grabs: 3, bad: 0 });
  assert.equal(r.indexers[0].name, "Bad", "worst first");
  assert.deepEqual(r.groups.map((x) => x.name), ["GRP"], "only groups with a bad grab");
});

test("indexer report runs over the apps' history and keeps the result", async () => {
  const store = new Store(mkdtempSync(join(tmpdir(), "thr-rep-")));
  store.insert({ id: "SABnzbd_nzo_x1", kind: "file", name: "Heat.1995.German", state: "held", refused: "Name check: Language: German" });
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const type = new URL(url).searchParams.get("eventType");
    const body = type === "grabbed"
      ? [{ downloadId: "SABnzbd_nzo_x1", data: { indexer: "NinjaCentral (Prowlarr)", releaseGroup: "GMA" } }, { downloadId: "y2", data: { indexer: "NinjaCentral (Prowlarr)", releaseGroup: "FLUX" } }]
      : [{ downloadId: "y2", data: {} }];
    return { ok: true, json: async () => body };
  };
  const rep = new IndexerReport({ apps: [{ name: "radarr", url: "http://radarr", key: "k" }], store, fetchFn });
  assert.equal(rep.refresh(), true);
  await rep.running;
  const last = rep.last();
  assert.equal(last.indexers[0].name, "NinjaCentral");
  assert.deepEqual({ grabs: last.indexers[0].grabs, failed: last.indexers[0].failed, refused: last.indexers[0].refused }, { grabs: 2, failed: 1, refused: 1 });
  assert.ok(calls.every((u) => u.startsWith("http://radarr/api/v3/history/since?date=")));
  store.close();
});
