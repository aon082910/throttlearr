// Backlog scan: look over every job in SABnzbd (most never went through Throttlearr) and find the ones not worth
// downloading. Nothing is removed by the scan; removing is a separate step, one kind at a time, from the web page.
//
// Kinds, in the order a job is put in one:
//   orphan     no app has it in its queue: nothing will import it when it is done.
//   language   the language check refuses it: no English and not the original language (as for new grabs).
//   badName    the name check refuses it: the name is for another title or year. Look before removing: a title in
//              another language (with the right year) can be the same film.
//   duplicate  another job in SABnzbd is for the same movie or episode; the one furthest along (then the oldest) is kept.
//   haveFile   the app already has a file for it. May be an upgrade the app wants: look before removing.
import { appQueue, removeFromQueue } from "./apps.js";
import { judgeRelease, targetFromRecord } from "./namecheck.js";

export const KINDS = ["orphan", "language", "badName", "missing", "duplicate", "haveFile"];
// Small pages: SABnzbd builds each answer in memory, and a 2000-job page on a 11,000-job queue costs it hundreds of MB.
const SAB_PAGE = 500;
// A job that started and lost this share of its data to missing articles cannot be repaired (par2 is usually 5-10%).
const MISSING_SHARE = 0.1;
const LIST_MAX = 3000; // jobs kept per kind in the saved result
const STALE_MS = 2 * 3_600_000; // a scan older than this must be run again before removing
const REMOVE_BATCH = 25; // jobs per app call when removing
const SAB_DELETE_TIMEOUT_MS = 300_000; // one delete call in a queue of thousands of jobs
// BACKLOG_AUTO=safe: the kinds removed every night, and when (server local time). Bad names and already-have-file
// jobs need a person to look first.
export const AUTO_KINDS = ["language", "missing", "duplicate"];
const AUTO_HOUR = 4;

/** What a queue item was grabbed for: one key per movie, episode or album. */
function targetKeys(q) {
  if (q.movieId) return [`movie:${q.movieId}`];
  if (q.episodeId) return [`episode:${q.episodeId}`];
  if (q.albumId) return [`album:${q.albumId}`];
  return [];
}

const hasFile = (q) => (q.movie ? q.movie.movieFileId > 0 || q.movie.hasFile === true : q.episode ? q.episode.hasFile === true || q.episodeHasFile === true : false);

/**
 * Pure part, for tests: slots = SABnzbd queue slots in queue order; queues = [{app, items}] (the apps' usenet queues).
 * Returns {counts, bytes, jobs: {kind: [...]}}.
 */
export function judgeBacklog(slots, queues, { language = true, ownIds = new Map() } = {}) {
  const byId = new Map();
  for (const { app, items } of queues) {
    for (const q of items) {
      const id = String(q.downloadId ?? "").toLowerCase();
      if (!id) continue;
      if (!byId.has(id)) byId.set(id, { app, items: [] });
      byId.get(id).items.push(q);
    }
  }
  const jobs = Object.fromEntries(KINDS.map((k) => [k, []]));
  const row = (s, extra) => ({ nzo: s.nzo_id, name: s.filename, cat: s.cat, bytes: Math.round((Number(s.mb) || 0) * 1e6), done: Number(s.percentage) || 0, ours: ownIds.has(s.nzo_id), ...extra });
  // A job that went through Throttlearr is known to the app by Throttlearr's id, not SABnzbd's.
  const lookup = (s) => byId.get(String(ownIds.get(s.nzo_id) ?? s.nzo_id).toLowerCase());
  // Categories some app tracks jobs in. An untracked job is an orphan only there: a category whose app tracks
  // nothing (an app that cannot reach SABnzbd, or one not set here) says nothing about its jobs.
  const tracked = new Set(slots.filter((s) => lookup(s)).map((s) => s.cat));
  const live = []; // tracked jobs not refused yet, for the duplicate pass
  for (const [i, s] of slots.entries()) {
    const t = lookup(s);
    if (!t) {
      if (tracked.has(s.cat)) jobs.orphan.push(row(s, { reason: "No app has it in its queue" }));
      continue;
    }
    const q = t.items[0];
    const base = { app: t.app.name, queueIds: t.items.map((x) => x.id) };
    const target = targetFromRecord({ movie: q.movie, series: q.series, episode: q.episode, languages: q.languages });
    const verdict = target ? judgeRelease(q.title ?? s.filename, target, { language }) : null;
    if (verdict) {
      jobs[verdict.kind === "language" ? "language" : "badName"].push(row(s, { ...base, reason: verdict.reason }));
      continue;
    }
    const mb = Number(s.mb) || 0;
    const missing = Number(s.mbmissing) || 0;
    if (mb > 0 && missing / mb >= MISSING_SHARE) {
      jobs.missing.push(row(s, { ...base, reason: `${Math.round(missing)} of ${Math.round(mb)} MB missing on the news servers` }));
      continue;
    }
    live.push({ s, i, base, keys: [...new Set(t.items.flatMap(targetKeys))], have: t.items.every(hasFile), title: q.movie?.title ?? q.series?.title ?? "" });
  }
  // Duplicates: per movie or episode, keep the job furthest along, then the one first in SABnzbd's queue.
  const byKey = new Map();
  for (const j of live) for (const k of j.keys) byKey.set(`${j.base.app}:${k}`, [...(byKey.get(`${j.base.app}:${k}`) ?? []), j]);
  const dup = new Map();
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    const keep = [...group].sort((a, b) => (Number(b.s.percentage) || 0) - (Number(a.s.percentage) || 0) || a.i - b.i)[0];
    for (const j of group) if (j !== keep && !dup.has(j)) dup.set(j, keep);
  }
  for (const j of live) {
    const keep = dup.get(j);
    if (keep) jobs.duplicate.push(row(j.s, { ...j.base, reason: `Same ${j.title || "item"} as ${keep.s.filename}` }));
    else if (j.have) jobs.haveFile.push(row(j.s, { ...j.base, reason: `${j.base.app} already has a file (may be an upgrade)` }));
  }
  const counts = {};
  const bytes = {};
  for (const k of KINDS) {
    counts[k] = jobs[k].length;
    bytes[k] = jobs[k].reduce((t, r) => t + r.bytes, 0);
  }
  return { counts, bytes, jobs };
}

export class Backlog {
  constructor({ cfg, store, upstream, apps, fetchFn, log = () => {} }) {
    Object.assign(this, { cfg, store, upstream, apps, fetchFn, log });
    this.running = null;
    this.removing = null;
  }

  /**
   * BACKLOG_AUTO=safe: once a night in the 04:00 hour, scan, then remove the safe kinds. Called every few minutes;
   * does nothing outside that hour or when it already ran in the last 20 hours. Returns the counts removed, or null.
   */
  async autoClean(now = new Date()) {
    if (this.cfg.backlogAuto !== "safe" || now.getHours() !== AUTO_HOUR || this.running || this.removing) return null;
    if (now.getTime() - Number(this.store.kvGet("backlogAutoAt", 0)) < 20 * 3_600_000) return null;
    this.store.kvSet("backlogAutoAt", now.getTime());
    await this.scan();
    const s = this.last();
    if (!s || s.error) return null;
    const done = {};
    for (const kind of AUTO_KINDS) {
      if (!s.counts[kind]) continue;
      try {
        done[kind] = (await this.remove(kind)).done;
      } catch (err) {
        this.log("backlog", `nightly cleanup: ${err.message}`);
        break;
      }
    }
    this.store.event(null, "backlog", `Nightly cleanup: ${AUTO_KINDS.map((k) => `${done[k] ?? 0} ${k}`).join(", ")} removed`);
    return done;
  }

  /** The last scan (full lists), or null. */
  last() {
    const raw = this.store.kvGet("backlogScan");
    return raw ? JSON.parse(raw) : null;
  }

  /** For the web page: the last scan's totals and the first few jobs of each kind. */
  summary(n = 25) {
    const s = this.last();
    const base = { running: Boolean(this.running), removing: this.removing };
    if (!s) return base;
    return { ...base, at: s.at, ms: s.ms, total: s.total, totalBytes: s.totalBytes, counts: s.counts, bytes: s.bytes, error: s.error ?? null, removed: s.removed ?? {}, jobs: Object.fromEntries(KINDS.map((k) => [k, s.jobs[k].slice(0, n)])) };
  }

  /** Read SABnzbd's whole queue and every app's usenet queue, then judge each job. Runs in the background. */
  scan() {
    if (this.running) return this.running;
    this.running = this.#scan()
      .catch((err) => {
        this.log("backlog", err.message);
        this.store.kvSet("backlogScan", JSON.stringify({ ...(this.last() ?? { counts: {}, bytes: {}, jobs: Object.fromEntries(KINDS.map((k) => [k, []])) }), error: err.message, at: Date.now() }));
      })
      .finally(() => { this.running = null; });
    return this.running;
  }

  async #scan() {
    const t0 = Date.now();
    const slots = [];
    for (let start = 0; ; start += SAB_PAGE) {
      const q = await this.upstream.queue({ start: String(start), limit: String(SAB_PAGE) });
      const page = q.slots ?? [];
      slots.push(...page);
      if (page.length < SAB_PAGE) break;
    }
    const apps = this.apps();
    const queues = [];
    for (const app of apps) queues.push({ app, items: await appQueue(app, { fetchFn: this.fetchFn }) });
    const ownIds = new Map(this.store.inClient().map((r) => [r.upstream_id, r.id]));
    const r = judgeBacklog(slots, queues, { language: this.cfg.languageCheck, ownIds });
    for (const k of KINDS) r.jobs[k] = r.jobs[k].slice(0, LIST_MAX);
    const result = { at: Date.now(), ms: Date.now() - t0, total: slots.length, totalBytes: slots.reduce((t, s) => t + (Number(s.mb) || 0) * 1e6, 0), apps: apps.map((a) => a.name), ...r };
    this.store.kvSet("backlogScan", JSON.stringify(result));
    this.store.event(null, "backlog", `Scanned ${slots.length} SABnzbd jobs: ${KINDS.map((k) => `${r.counts[k]} ${k}`).join(", ")}`);
    this.log("backlog", `scanned ${slots.length} jobs in ${result.ms} ms`, JSON.stringify(r.counts));
    return result;
  }

  /**
   * Remove every job of one kind from the last scan. Jobs the apps track are removed through the app (so it forgets
   * them too): bad names are blocklisted, the rest are not (a duplicate or an upgrade is not a bad release). No new
   * search is started: thousands at once would flood the indexers; the apps' own searches pick the items up later.
   * Orphans are deleted in SABnzbd directly (no app knows them).
   */
  async remove(kind) {
    if (!KINDS.includes(kind)) throw new Error("unknown kind");
    if (this.removing) throw new Error(`already removing ${this.removing}`);
    const s = this.last();
    if (!s || s.error) throw new Error("scan first");
    if (Date.now() - s.at > STALE_MS) throw new Error("the last scan is more than 2 hours old: scan again first");
    const list = s.jobs[kind];
    this.removing = kind;
    const gone = new Set(); // nzo ids removed, counted per batch the client or app confirmed
    let error = null;
    try {
      if (kind === "orphan") {
        for (let i = 0; i < list.length; i += 100) {
          const part = list.slice(i, i + 100);
          await this.upstream.call({ mode: "queue", name: "delete", value: part.map((j) => j.nzo).join(","), del_files: "1" }, { timeoutMs: SAB_DELETE_TIMEOUT_MS });
          for (const j of part) gone.add(j.nzo);
        }
      } else {
        // The app only forgets the item (and blocklists it); Throttlearr deletes it in SABnzbd itself. Letting the app
        // delete it in the client made the app call Throttlearr's SABnzbd front once per item, and one slow delete in
        // a queue of thousands made the app fail the whole batch.
        // The app's queue ids change as it refreshes, so they are read again now, by download id.
        const apps = new Map(this.apps().map((a) => [a.name, a]));
        const appIdOf = new Map(this.store.inClient().map((r) => [r.upstream_id, r.id]));
        const byApp = new Map();
        for (const j of list) byApp.set(j.app, [...(byApp.get(j.app) ?? []), j]);
        for (const [name, jobs] of byApp) {
          const app = apps.get(name);
          if (!app) continue;
          const fresh = new Map();
          for (const x of await appQueue(app, { fetchFn: this.fetchFn })) {
            const id = String(x.downloadId ?? "").toLowerCase();
            if (id) fresh.set(id, [...(fresh.get(id) ?? []), x.id]);
          }
          // A release missing its articles is dead: blocklisted, and the app searches again (few at a time).
          const opts = { fetchFn: this.fetchFn, removeFromClient: false, blocklist: kind === "badName" || kind === "language" || kind === "missing", skipRedownload: kind !== "missing" };
          for (let i = 0; i < jobs.length; i += REMOVE_BATCH) {
            const part = jobs.slice(i, i + REMOVE_BATCH);
            const ids = part.flatMap((j) => fresh.get(String(appIdOf.get(j.nzo) ?? j.nzo).toLowerCase()) ?? []);
            if (ids.length) {
              try {
                await removeFromQueue(app, ids, opts);
              } catch (err) {
                // One id the app no longer knows (404) fails the whole bulk call: then one at a time, skipping those.
                if (!/answered 404/.test(err.message)) throw err;
                for (const id of ids) await removeFromQueue(app, [id], opts).catch((e) => { if (!/answered 404/.test(e.message)) throw e; });
              }
            }
            await this.upstream.call({ mode: "queue", name: "delete", value: part.map((j) => j.nzo).join(","), del_files: "1" }, { timeoutMs: SAB_DELETE_TIMEOUT_MS });
            for (const j of part) gone.add(j.nzo);
          }
        }
      }
    } catch (err) {
      error = err.message;
      throw err;
    } finally {
      this.removing = null;
      const rest = list.filter((j) => !gone.has(j.nzo));
      const done = gone.size;
      const left = { ...s, jobs: { ...s.jobs, [kind]: rest }, counts: { ...s.counts, [kind]: rest.length }, removed: { ...(s.removed ?? {}), [kind]: ((s.removed ?? {})[kind] ?? 0) + done } };
      left.bytes = { ...s.bytes, [kind]: rest.reduce((t, r) => t + r.bytes, 0) };
      this.store.kvSet("backlogScan", JSON.stringify(left));
      this.store.event(null, "backlog", `Removed ${done} of ${list.length} ${kind} jobs from the web page${error ? ` (stopped: ${error}; scan again to see what is left)` : ""}`);
    }
    return { done: gone.size };
  }
}
