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
    `);
  }

  kvGet(k, def = null) {
    const r = this.db.prepare("SELECT v FROM kv WHERE k = ?").get(k);
    return r ? r.v : def;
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
        `INSERT INTO jobs(id, kind, name, cat, priority, pp, script, size, url, state, reason, created, held_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(job.id, job.kind, job.name, job.cat ?? null, job.priority ?? 0, job.pp ?? null, job.script ?? null, job.size ?? null, job.url ?? null,
        job.state, job.reason ?? null, now, job.state === "held" ? now : null);
    if (job.nzb) writeFileSync(join(this.heldDir, `${job.id}.nzb`), job.nzb);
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
