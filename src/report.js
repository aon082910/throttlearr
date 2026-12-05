// Indexer report: which indexers and release groups waste grabs. For each app, its own history of the last
// REPORT_DAYS days: every grab (with the indexer and release group), every failed download, joined with the grabs
// Throttlearr refused (bad name, language, size, bad NZB) by download id. A refused grab is also reported failed to
// the app, so it counts once, as refused. Read-only: nothing in the apps is changed.

const HISTORY_TIMEOUT_MS = 300_000; // Sonarr's 30 days of history can take minutes to answer
const MIN_GRABS = 3; // a group with fewer grabs says nothing yet
const TOP = 20;

const api = (app) => `${app.url}/api/${app.name === "lidarr" ? "v1" : "v3"}`;

/** The app's history records of one event type since a date, all at once (history/since has no paging). */
export async function historySince(app, eventType, since, { fetchFn = fetch, timeoutMs = HISTORY_TIMEOUT_MS } = {}) {
  const url = `${api(app)}/history/since?date=${encodeURIComponent(new Date(since).toISOString())}&eventType=${eventType}`;
  const res = await fetchFn(url, { headers: { "X-Api-Key": app.key }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${app.name} answered ${res.status}`);
  const body = await res.json();
  return Array.isArray(body) ? body : body?.records ?? [];
}

/** A refusal reason ("Name check: Language: ...", "Size: ...") -> its kind. */
export function refusalKind(reason) {
  const r = String(reason ?? "");
  if (/^Name check: Language/i.test(r)) return "language";
  if (/^Name check/i.test(r)) return "name";
  if (/^Size/i.test(r)) return "size";
  return "nzb";
}

const blank = () => ({ grabs: 0, failed: 0, refused: 0, kinds: { name: 0, language: 0, size: 0, nzb: 0 } });
const indexerName = (s) => String(s || "unknown").replace(/\s*\(Prowlarr\)$/i, "");

/**
 * grabs, failures: [{app, downloadId, indexer, group}]; refused: Map download id (lower case) -> refusal reason.
 * Returns {indexers, groups}: rows sorted by bad share (failed + refused of grabs), worst first.
 */
export function buildReport({ grabs, failures, refused }) {
  const byIndexer = new Map();
  const byGroup = new Map();
  const row = (map, key) => {
    if (!map.has(key)) map.set(key, blank());
    return map.get(key);
  };
  const seen = new Map(); // download id -> {indexer, group}, from the grab
  for (const g of grabs) {
    const id = String(g.downloadId ?? "").toLowerCase();
    if (!id || seen.has(id)) continue; // a season pack has one record per episode: one grab
    const who = { indexer: indexerName(g.indexer), group: g.group || null };
    seen.set(id, who);
    row(byIndexer, who.indexer).grabs++;
    if (who.group) row(byGroup, who.group).grabs++;
  }
  const add = (who, fn) => {
    fn(row(byIndexer, who.indexer));
    if (who.group) fn(row(byGroup, who.group));
  };
  const counted = new Set();
  for (const [id, reason] of refused) {
    const who = seen.get(id);
    if (!who) continue; // grabbed before the window
    counted.add(id);
    const kind = refusalKind(reason);
    add(who, (r) => { r.refused++; r.kinds[kind]++; });
  }
  for (const f of failures) {
    const id = String(f.downloadId ?? "").toLowerCase();
    if (!id || counted.has(id)) continue;
    counted.add(id);
    const who = seen.get(id) ?? { indexer: indexerName(f.indexer), group: f.group || null };
    if (!seen.has(id)) continue; // failed in the window, grabbed before it: no grab to set it against
    add(who, (r) => r.failed++);
  }
  const rows = (map, min) =>
    [...map.entries()]
      .filter(([, r]) => r.grabs >= min)
      .map(([name, r]) => ({ name, ...r, bad: r.grabs ? Math.round(((r.failed + r.refused) / r.grabs) * 100) : 0 }))
      .sort((a, b) => b.bad - a.bad || b.grabs - a.grabs);
  return { indexers: rows(byIndexer, 1), groups: rows(byGroup, MIN_GRABS).filter((r) => r.failed + r.refused > 0).slice(0, TOP) };
}

const pick = (app) => (r) => ({ app: app.name, downloadId: r.downloadId, indexer: r.data?.indexer, group: r.data?.releaseGroup });

/** Runs in the background (minutes), keeps the last result in kv "indexerReport". */
export class IndexerReport {
  constructor({ apps, store, days = 30, fetchFn = fetch, log = () => {}, now = () => Date.now() }) {
    Object.assign(this, { apps, store, days, fetchFn, log, now });
    this.running = null;
  }

  #apps() {
    return typeof this.apps === "function" ? this.apps() : this.apps;
  }

  last() {
    const raw = this.store.kvGet("indexerReport");
    try {
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  /** Start a run unless one is going; returns at once. */
  refresh() {
    if (this.running || !this.#apps().length) return false;
    this.running = this.#run()
      .catch((err) => this.log("report", err.message))
      .finally(() => (this.running = null));
    return true;
  }

  /** A new run when the last one is older than maxAgeMs. */
  refreshIfOld(maxAgeMs) {
    const last = this.last();
    if (!last || this.now() - last.at > maxAgeMs) this.refresh();
  }

  async #run() {
    const started = this.now();
    const since = started - this.days * 86_400_000;
    const grabs = [];
    const failures = [];
    const errors = [];
    for (const app of this.#apps()) {
      try {
        // Lidarr and Whisparr answer the same history/since call.
        grabs.push(...(await historySince(app, "grabbed", since, { fetchFn: this.fetchFn })).map(pick(app)));
        failures.push(...(await historySince(app, "downloadFailed", since, { fetchFn: this.fetchFn })).map(pick(app)));
      } catch (err) {
        errors.push(`${app.name}: ${err.message}`);
      }
    }
    const refused = new Map(this.store.refusedSince(since).map((j) => [String(j.id).toLowerCase(), j.refused]));
    const report = buildReport({ grabs, failures, refused });
    const out = { at: this.now(), days: this.days, took: this.now() - started, errors, ...report };
    this.store.kvSet("indexerReport", JSON.stringify(out));
    this.log("report", `indexer report: ${report.indexers.length} indexers, ${report.groups.length} groups, ${Math.round(out.took / 1000)} s`);
    return out;
  }
}
