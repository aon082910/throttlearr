// State lives in SQLite (node:sqlite, built into Node 22: no native module to compile, which keeps the image small).
// A held job's NZB bytes are kept as a file next to the database; the row holds everything else.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/** How long a released job's id link is kept if the app never deletes it. */
export const RELEASED_KEEP_MS = 180 * 86_400_000;

export const newId = () => `SABnzbd_nzo_${randomBytes(10).toString("hex")}`;

export class Store {
  constructor(dir) {
    mkdirSync(join(dir, "held"), { recursive: true });
    this.heldDir = join(dir, "held");
    this.db = new DatabaseSync(dir === ":memory:" ? ":memory:" : join(dir, "throttlearr.db"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      -- 0.16.0: wait up to 5 s for a lock instead of failing, because throttlearr reset-password writes from another process.
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,              -- 'file' (NZB uploaded) or 'url' (client fetches it)
        name TEXT NOT NULL,
        cat TEXT, priority INTEGER NOT NULL DEFAULT 0, pp TEXT, script TEXT,
        size INTEGER, url TEXT,
        state TEXT NOT NULL,             -- held | releasing | released | rejected | expired | removed
        reason TEXT,
        boost INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL, held_at INTEGER, released_at INTEGER,
        upstream_id TEXT
      );
      CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state);
      CREATE INDEX IF NOT EXISTS jobs_upstream ON jobs(upstream_id);
      CREATE TABLE IF NOT EXISTS adds (ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS events (ts INTEGER NOT NULL, job_id TEXT, kind TEXT NOT NULL, msg TEXT);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
      -- 0.16.0: web page sessions (AoN sign-in). hash = SHA-256 hex of the cookie token, never the token itself.
      CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);
    `);
    // 0.1.8: in_client = 1 while a job that went through Throttlearr is still in the client's queue (COUNT_MODE=own).
    if (!this.db.prepare("PRAGMA table_info(jobs)").all().some((c) => c.name === "in_client")) {
      this.db.exec("ALTER TABLE jobs ADD COLUMN in_client INTEGER NOT NULL DEFAULT 0");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS jobs_in_client ON jobs(in_client) WHERE in_client = 1");
    // 0.2.0: name check result for a held job (null = not checked yet, "ok", "none" = app has no record, or
    // "warn: <reason>") and how many lookups were tried.
    const cols = this.db.prepare("PRAGMA table_info(jobs)").all().map((c) => c.name);
    if (!cols.includes("name_check")) this.db.exec("ALTER TABLE jobs ADD COLUMN name_check TEXT");
    if (!cols.includes("name_tries")) this.db.exec("ALTER TABLE jobs ADD COLUMN name_tries INTEGER NOT NULL DEFAULT 0");
    // 0.2.3: the movie a job was compared with (JSON {title, originalTitle, year}), so a refusal can be judged again.
    if (!cols.includes("name_target")) this.db.exec("ALTER TABLE jobs ADD COLUMN name_target TEXT");
    // 0.3.0: replacing refused grabs. refused = why it was refused; replace = pending | replaced | done;
    // replace_key = app and what it was grabbed for ("radarr:movie:12"); replace_tries = app lookups tried.
    for (const [c, t] of [["refused", "TEXT"], ["replace", "TEXT"], ["replace_key", "TEXT"], ["replace_tries", "INTEGER NOT NULL DEFAULT 0"], ["replace_with", "TEXT"]]) {
      if (!cols.includes(c)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${c} ${t}`);
    }
    // 0.7.1: what a job was grabbed for ("radarr:movie:12"), from the name check lookup, to find a newer grab of it.
    if (!cols.includes("target_key")) this.db.exec("ALTER TABLE jobs ADD COLUMN target_key TEXT");
    // 0.11.0: the TMDB/TVDB ids of what a job was grabbed for ("movie:tmdb:12 ..."), to match Seerr requests.
    if (!cols.includes("media_keys")) this.db.exec("ALTER TABLE jobs ADD COLUMN media_keys TEXT");
    // 0.13.0: article check result ("ok 0/20", "none", "warn: <reason>") and lookups tried.
    if (!cols.includes("article_check")) this.db.exec("ALTER TABLE jobs ADD COLUMN article_check TEXT");
    if (!cols.includes("article_tries")) this.db.exec("ALTER TABLE jobs ADD COLUMN article_tries INTEGER NOT NULL DEFAULT 0");
    // 0.15.0: media check of a finished download. media_check = "ok", "warn: <reason>", "refused: <reason>" or
    // "skip: <reason>" (null = not judged); media_seen = when it was first seen finished; media_key and media_at = what
    // it was grabbed for and when it was judged, for the cap on refusals.
    for (const [c, t] of [["media_check", "TEXT"], ["media_seen", "INTEGER"], ["media_key", "TEXT"], ["media_at", "INTEGER"]]) {
      if (!cols.includes(c)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${c} ${t}`);
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS events_ts ON events(ts)"); // 0.8.1: the 24-hour counts on every page read
    // 0.5.0: torrents held by the qBittorrent front, kept apart from the SABnzbd jobs. hash = info-hash (lower case);
    // fields = the add form's other fields (JSON); link = a magnet link, or null when a .torrent file is kept.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS torrents (
        hash TEXT PRIMARY KEY, name TEXT NOT NULL, cat TEXT, size INTEGER, link TEXT, file_name TEXT, fields TEXT,
        state TEXT NOT NULL, reason TEXT, created INTEGER NOT NULL, released_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS torrents_state ON torrents(state);
    `);
    // 0.6.0: name and language check for torrents. name_check as for jobs; refused = why (then the app is asked to
    // remove and blocklist it); refuse_tries = app queue lookups tried.
    const tcols = this.db.prepare("PRAGMA table_info(torrents)").all().map((c) => c.name);
    for (const [c, t] of [["name_check", "TEXT"], ["name_tries", "INTEGER NOT NULL DEFAULT 0"], ["refused", "TEXT"], ["refuse_tries", "INTEGER NOT NULL DEFAULT 0"]]) {
      if (!tcols.includes(c)) this.db.exec(`ALTER TABLE torrents ADD COLUMN ${c} ${t}`);
    }
  }

  /** t: {hash, name, cat, size, link, fileName, fields, file?: Buffer, reason} */
  holdTorrent(t, now = Date.now()) {
    this.db.prepare(
      `INSERT INTO torrents(hash, name, cat, size, link, file_name, fields, state, reason, created) VALUES(?,?,?,?,?,?,?,'held',?,?)
       ON CONFLICT(hash) DO UPDATE SET name = excluded.name, cat = excluded.cat, size = excluded.size, link = excluded.link,
         file_name = excluded.file_name, fields = excluded.fields, state = 'held', reason = excluded.reason, created = excluded.created, released_at = NULL,
         name_check = NULL, name_tries = 0, refused = NULL, refuse_tries = 0`
    ).run(t.hash, t.name, t.cat ?? null, t.size ?? null, t.link ?? null, t.fileName ?? null, JSON.stringify(t.fields ?? {}), t.reason ?? null, now);
    if (t.file) writeFileSync(join(this.heldDir, `${t.hash}.torrent`), t.file);
  }
  heldTorrents() {
    return this.db.prepare("SELECT * FROM torrents WHERE state = 'held' ORDER BY created").all();
  }
  /** The last n torrents refused by a check (newest first). */
  refusedTorrents(n = 20) {
    return this.db.prepare("SELECT * FROM torrents WHERE refused IS NOT NULL AND state = 'removed' ORDER BY released_at DESC LIMIT ?").all(n);
  }
  torrent(hash) {
    return this.db.prepare("SELECT * FROM torrents WHERE hash = ?").get(String(hash).toLowerCase()) ?? null;
  }
  torrentFile(hash) {
    const p = join(this.heldDir, `${hash}.torrent`);
    return existsSync(p) ? readFileSync(p) : null;
  }
  /** state: released | removed. The kept file goes. */
  endTorrent(hash, state, reason = null, now = Date.now()) {
    this.db.prepare("UPDATE torrents SET state = ?, reason = COALESCE(?, reason), released_at = ? WHERE hash = ?").run(state, reason, now, hash);
    rmSync(join(this.heldDir, `${hash}.torrent`), { force: true });
  }
  setTorrentReason(hash, reason) {
    this.db.prepare("UPDATE torrents SET reason = ? WHERE hash = ?").run(reason, hash);
  }
  setTorrentCat(hash, cat) {
    this.db.prepare("UPDATE torrents SET cat = ? WHERE hash = ?").run(cat, hash);
  }
  /** fields: some of name_check, name_tries, refused, refuse_tries, reason. */
  updateTorrent(hash, fields) {
    const keys = Object.keys(fields).filter((k) => ["name_check", "name_tries", "refused", "refuse_tries", "reason"].includes(k));
    if (!keys.length) return;
    this.db.prepare(`UPDATE torrents SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE hash = ?`).run(...keys.map((k) => fields[k]), hash);
  }

  /** Jobs refused by Throttlearr's checks since a time (for the indexer report). */
  refusedSince(ts) {
    return this.db.prepare("SELECT id, refused FROM jobs WHERE refused IS NOT NULL AND created >= ?").all(ts);
  }

  /** Keep the first media verdict of a job. false when it already has one. */
  setMediaCheck(id, check, key = null, now = Date.now()) {
    return this.db.prepare("UPDATE jobs SET media_check = ?, media_key = ?, media_at = ? WHERE id = ? AND media_check IS NULL").run(check, key, now, id).changes === 1;
  }
  mediaRefusedSince(key, ts) {
    return this.db.prepare("SELECT COUNT(*) AS c FROM jobs WHERE media_key = ? AND media_check LIKE 'refused:%' AND media_at >= ?").get(key, ts).c;
  }

  /** Events per kind since a time: {released: 40, rejected: 3, ...}. */
  eventCounts(since) {
    return Object.fromEntries(this.db.prepare("SELECT kind, COUNT(*) AS n FROM events WHERE ts >= ? GROUP BY kind").all(since).map((r) => [r.kind, r.n]));
  }

  kvGet(k, def = null) {
    const r = this.db.prepare("SELECT v FROM kv WHERE k = ?").get(k);
    return r ? r.v : def;
  }
  kvDelete(k) {
    this.db.prepare("DELETE FROM kv WHERE k = ?").run(k);
  }
  sessionAdd(hash, user, created, expires) {
    this.db.prepare("INSERT INTO sessions(hash, user, created, expires) VALUES(?, ?, ?, ?)").run(hash, user, created, expires);
  }
  sessionGet(hash) {
    return this.db.prepare("SELECT user, created, expires FROM sessions WHERE hash = ?").get(hash) ?? null;
  }
  sessionDelete(hash) {
    this.db.prepare("DELETE FROM sessions WHERE hash = ?").run(hash);
  }
  /** Ends every session, or every one but `keep` (the session that changed the password). */
  sessionsClear(keep = null) {
    this.db.prepare("DELETE FROM sessions WHERE hash IS NOT ?").run(keep);
  }
  sessionsPrune(now) {
    this.db.prepare("DELETE FROM sessions WHERE expires <= ?").run(now);
  }
  kvSet(k, v) {
    this.db.prepare("INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, String(v));
  }

  event(jobId, kind, msg, ts = Date.now()) {
    this.db.prepare("INSERT INTO events(ts, job_id, kind, msg) VALUES(?,?,?,?)").run(ts, jobId, kind, msg);
  }
  recentEvents(limit = 50) {
    return this.db.prepare("SELECT ts, job_id AS jobId, kind, msg FROM events ORDER BY ts DESC, rowid DESC LIMIT ?").all(limit);
  }

  recordAdd(ts = Date.now()) {
    this.db.prepare("INSERT INTO adds(ts) VALUES(?)").run(ts);
  }
  addsSince(ts) {
    return this.db.prepare("SELECT COUNT(*) AS c FROM adds WHERE ts >= ?").get(ts).c;
  }

  /** job: {id, kind, name, cat, priority, pp, script, size, url, state, reason, nzb?: Buffer} */
  insert(job, now = Date.now()) {
    this.db
      .prepare(
        `INSERT INTO jobs(id, kind, name, cat, priority, pp, script, size, url, state, reason, created, held_at, name_check, name_target, refused, replace)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(job.id, job.kind, job.name, job.cat ?? null, job.priority ?? 0, job.pp ?? null, job.script ?? null, job.size ?? null, job.url ?? null,
        job.state, job.reason ?? null, now, job.state === "held" ? now : null, job.name_check ?? null, job.name_target ?? null, job.refused ?? null, job.replace ?? null);
    if (job.nzb) writeFileSync(join(this.heldDir, `${job.id}.nzb`), job.nzb);
  }
  /** A job the gate sent straight on: kept under the client's id so it can be counted and found again. */
  insertSent(job, upstreamId, now = Date.now()) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO jobs(id, kind, name, cat, priority, pp, script, size, url, state, created, released_at, upstream_id, in_client)
         VALUES(?,?,?,?,?,?,?,?,?,'released',?,?,?,1)`
      )
      .run(upstreamId, job.kind, job.name, job.cat ?? null, job.priority ?? 0, job.pp ?? null, job.script ?? null, job.size ?? null, job.url ?? null, now, now, upstreamId);
  }
  /** Jobs that went through Throttlearr and were last seen in the client's queue. */
  inClient() {
    return this.db.prepare("SELECT id, upstream_id, cat FROM jobs WHERE in_client = 1 AND upstream_id IS NOT NULL").all();
  }
  leftClient(upstreamId) {
    this.db.prepare("UPDATE jobs SET in_client = 0 WHERE upstream_id = ?").run(upstreamId);
  }

  nzb(id) {
    return readFileSync(join(this.heldDir, `${id}.nzb`));
  }
  hasNzb(id) {
    return existsSync(join(this.heldDir, `${id}.nzb`));
  }
  saveNzb(id, nzb) {
    writeFileSync(join(this.heldDir, `${id}.nzb`), nzb);
  }
  dropNzb(id) {
    rmSync(join(this.heldDir, `${id}.nzb`), { force: true });
  }

  get(id) {
    return this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) ?? null;
  }
  byUpstream(upstreamId) {
    return this.db.prepare("SELECT * FROM jobs WHERE upstream_id = ?").get(upstreamId) ?? null;
  }
  inState(...states) {
    const q = states.map(() => "?").join(",");
    return this.db.prepare(`SELECT * FROM jobs WHERE state IN (${q}) ORDER BY created`).all(...states);
  }
  /** The latest job with this name refused by the name check, if any (the same release from another indexer). */
  nameRejected(name) {
    return this.db.prepare("SELECT * FROM jobs WHERE name = ? AND reason LIKE 'Name check:%' ORDER BY created DESC LIMIT 1").get(name) ?? null;
  }
  /** How many refused grabs for this target were replaced since ts (a cap stops a search loop). */
  replacedSince(key, ts) {
    return this.db.prepare("SELECT COUNT(*) AS c FROM jobs WHERE replace_key = ? AND replace = 'replaced' AND created >= ?").get(key, ts).c;
  }
  /** The latest replacement grabbed for this target since ts (its name in replace_with), if any. */
  lastReplacement(key, ts) {
    return this.db.prepare("SELECT * FROM jobs WHERE replace_key = ? AND replace = 'replaced' AND created >= ? ORDER BY created DESC LIMIT 1").get(key, ts) ?? null;
  }
  /** Whether a search for this target since ts found nothing that passes (so it is not searched again soon). */
  searchedEmptySince(key, ts) {
    return !!this.db.prepare("SELECT 1 FROM jobs WHERE replace_key = ? AND replace = 'empty' AND created >= ? LIMIT 1").get(key, ts);
  }
  /** Names refused for this target before, so a replacement is never one of them. */
  refusedNames(key) {
    return this.db.prepare("SELECT name FROM jobs WHERE replace_key = ?").all(key).map((r) => r.name);
  }
  /** A held job with this name and category, if any (duplicate grabs). */
  heldTwin(name, cat) {
    return this.db.prepare("SELECT * FROM jobs WHERE state = 'held' AND name = ? AND cat IS ? ORDER BY created LIMIT 1").get(name, cat ?? null) ?? null;
  }
    heldCount() {
    return this.db.prepare("SELECT COUNT(*) AS c FROM jobs WHERE state = 'held'").get().c;
  }

  /** Compare-and-set: only one caller can move a job from `from` to `to`, so a job is never sent twice. */
  transition(id, from, to, fields = {}) {
    const sets = ["state = ?", ...Object.keys(fields).map((k) => `${k} = ?`)];
    const r = this.db.prepare(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ? AND state = ?`).run(to, ...Object.values(fields), id, from);
    return r.changes === 1;
  }
  update(id, fields) {
    const keys = Object.keys(fields);
    this.db.prepare(`UPDATE jobs SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...Object.values(fields), id);
  }

  /**
   * Forget old bookkeeping so the database does not grow for ever.
   * A released job is NOT forgotten after a week: its row is the only link between the id the app knows and the real
   * client's id, and with a long backlog a job can sit in the client for weeks. It goes when the app deletes it from
   * the queue or history (it becomes "removed"), or after RELEASED_KEEP_MS as a last resort.
   */
  prune(now = Date.now()) {
    const week = now - 7 * 86_400_000;
    this.db.prepare("DELETE FROM adds WHERE ts < ?").run(now - 3_600_000 * 2);
    this.db.prepare("DELETE FROM events WHERE ts < ?").run(week);
    const old = `(state IN ('rejected','expired','removed') AND COALESCE(released_at, created) < ?) OR (state = 'released' AND COALESCE(released_at, created) < ?)`;
    const args = [week, now - RELEASED_KEEP_MS];
    for (const j of this.db.prepare(`SELECT id FROM jobs WHERE ${old}`).all(...args)) this.dropNzb(j.id);
    this.db.prepare(`DELETE FROM jobs WHERE ${old}`).run(...args);
  }

  close() {
    this.db.close();
  }
}
