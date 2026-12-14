// The engine decides, for every new download, "send it to the client now" or "keep it here", and later releases
// held ones when the rules say there is room. The rules themselves are in rules.js; this file does the I/O around them.
import { statfsSync } from "node:fs";
import { admit, selectReleases, afterSend, catKey } from "./rules.js";
import { parseNzb, payloadBytes, nzbVerdict } from "./nzb.js";
import { newId } from "./store.js";
import { Seerr, grabKeys } from "./seerr.js";
import { NntpClient, sampleNzb, articleVerdict } from "./articles.js";
import { judgeRelease, targetFromRecord, langNames } from "./namecheck.js";
import { appsFromConfig, findGrab, searchFor, searchReleases, pickRelease, grabRelease } from "./apps.js";

const HOUR = 3_600_000;
const CHECK_SOON_MS = 5_000; // a grab held for the name check is looked up this soon (the app has written its record)
const MEASURE_CACHE_MS = 5_000; // a burst of grabs (a season search) reuses one reading of the client
const PAUSED_PAGE = "1000";
const NAME_TRIES = 3; // lookups (one per tick) before a grab the app has no record of is let go unchecked
const NAME_BATCH = 25; // lookups per tick at most
const NAME_TIMEOUT_MS = 5_000;
const ARTICLE_TRIES = 3; // news server errors before a job is let go unchecked
const ARTICLE_BATCH = 10; // jobs per tick at most
const REPLACE_TRIES = 5; // app lookups (one per tick) before a refused grab no app knows is just reported failed
const REPLACE_PER_DAY = 3; // replacements per movie / episode / season / album a day, so a bad search cannot loop
const REPLACE_BATCH = 3; // app searches per pass (each takes 20-60 s)
const EMPTY_WAIT_MS = 6 * HOUR;
const STUCK_EVERY_MS = 10 * 60_000; // how often sent jobs are looked at for progress (STUCK_HOURS)
const STUCK_QUEUE_MB = 1000;
const SIZE_MIN_SHARE = 0.5; // an NZB holding less than this share of the size the indexer listed is incomplete // SABnzbd must have downloaded this much meanwhile, or nothing is called stuck // a target whose search found nothing that passes is not searched again for this long

/** Fetch an NZB the app gave by URL, with a size cap, so it can be checked and sized like an upload. */
async function fetchNzb(url, { maxBytes, fetchFn = fetch }) {
  if (!/^https?:\/\//i.test(url)) throw new Error("not an http(s) URL");
  const res = await fetchFn(url, { signal: AbortSignal.timeout(30_000), redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (Number(res.headers.get("content-length")) > maxBytes) throw new Error("larger than MAX_NZB_MB");
  const chunks = [];
  let n = 0;
  for await (const c of res.body) {
    n += c.length;
    if (n > maxBytes) throw new Error("larger than MAX_NZB_MB");
    chunks.push(c);
  }
  const nzb = Buffer.concat(chunks);
  if (!/<nzb[\s>]/i.test(nzb.subarray(0, 65_536).toString("utf8"))) throw new Error("the answer is not an NZB");
  const cd = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(res.headers.get("content-disposition") ?? "")?.[1];
  return { nzb, fileName: cd ? decodeURIComponent(cd).replace(/\.nzb$/i, "").trim() : null };
}

function diskFree(path) {
  try {
    const s = statfsSync(path);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null; // unknown never blocks
  }
}

/** SIZE_CHECK: the NZB's payload against the size the indexer listed (the app keeps it in the grab record). */
function sizeVerdict(j, rec, mode) {
  const listed = Number(rec?.data?.size) || 0;
  if (mode === "off" || !listed || !(j.size > 0) || j.size >= listed * SIZE_MIN_SHARE) return null;
  return { kind: "size", reason: `Size: the NZB holds ${(j.size / 1e9).toFixed(2)} GB of the ${(listed / 1e9).toFixed(2)} GB the indexer listed (incomplete)` };
}

export class Engine {
  constructor({ cfg, store, upstream, now = () => new Date(), freeBytes = diskFree, log = () => {}, notify = { push() {} }, fetchFn = fetch }) {
    Object.assign(this, { cfg, store, upstream, now, freeBytes, log, notify, fetchFn });
    // Counted since start (Prometheus copes with the reset on restart).
    this.counters = { sent: 0, released: 0, rejected: 0, expired: 0, duplicates: 0, urlFetched: 0, urlFetchFailed: 0, nameMismatch: 0, replaced: 0, mediaRefused: 0, mediaWarned: 0, mediaSkipped: 0 };
    this.heldAlerted = false;
    this.chain = Promise.resolve();
    this.last = { ok: null, error: null, active: 0, bytesLeft: null, paused: false, at: 0 };
    this.timer = null;
    this.measured = null; // {state, paused, at}: the last reading, reused for MEASURE_CACHE_MS by add()
    this.nntp = () => new NntpClient({ host: cfg.nntpHost, port: cfg.nntpPort, ssl: cfg.nntpSsl, user: cfg.nntpUser, password: cfg.nntpPassword });
    this.seerr = cfg.seerrUrl ? new Seerr({ url: cfg.seerrUrl, key: cfg.seerrKey, fetchFn: (...a) => this.fetchFn(...a), log }) : null;
  }

  /** Was this held job requested in Seerr (from the last list read)? */
  requested(j) {
    return Boolean(this.seerr?.has(j.media_keys));
  }

  // ---- runtime switches (set from the web page, kept across restarts) -------------------------------------------
  flags() {
    const k = (name, def) => (this.store.kvGet(name) === null ? def : this.store.kvGet(name) === "1");
    return { failOpen: k("failOpen", this.cfg.failOpen), paused: k("paused", false), dryRun: k("dryRun", this.cfg.dryRun) };
  }
  setFlag(name, value) {
    if (!["failOpen", "paused", "dryRun"].includes(name)) throw new Error("unknown switch");
    this.store.kvSet(name, value ? "1" : "0");
    this.store.event(null, "switch", `${name} turned ${value ? "on" : "off"}`);
    this.kick();
  }

  limits() {
    const c = this.cfg;
    return { countMode: c.countMode, maxActive: c.maxActive, maxActiveBytes: c.maxActiveBytes, addsPerHour: c.addsPerHour, minFreeBytes: c.minFreeBytes, windows: c.windows, categoryLimits: c.categoryLimits };
  }

  // One thing at a time touches the decision: two grabs arriving together must not both see the same free slot.
  #serial(fn) {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * What the real client has to do now. Counts jobs Throttlearr did not add too: that is what filled SABnzbd.
   * Two small calls instead of the whole queue (SABnzbd answers limit=1 with the totals for every job, in a few ms;
   * a 5000-job page took about half a second on a 12,000-job queue): the totals, and the jobs paused by hand, which
   * do not count as work. If a client ignores the status filter, only the slots really marked Paused are counted.
   */
  async measure({ maxAgeMs = 0 } = {}) {
    if (maxAgeMs > 0 && this.measured && Date.now() - this.measured.at < maxAgeMs) return this.measured;
    try {
      const q = await this.upstream.queue({ limit: "1" }); // totals and the client's pause switch, in a few ms
      const counted = this.cfg.countMode === "own" ? await this.#countOwn() : await this.#countAll(q);
      const state = {
        ...counted,
        addsLastHour: this.store.addsSince(Date.now() - HOUR),
        freeBytes: this.cfg.minFreeBytes !== null ? this.freeBytes(this.cfg.downloadPath) : null,
      };
      if (this.last.ok === false) this.notify.push("upstream-up", "SABnzbd is reachable again");
      const paused = q.paused === true || q.paused === "True";
      this.watchSpeed(q, paused);
      this.last = { ok: true, error: null, active: state.active, bytesLeft: state.bytesLeft, paused, at: Date.now() };
      this.measured = { state, paused, at: Date.now() };
      return this.measured;
    } catch (err) {
      this.measured = null;
      if (this.last.ok !== false) this.notify.push("upstream-down", `SABnzbd cannot be reached: ${err.message}`);
      this.last = { ...this.last, ok: false, error: err.message, at: Date.now() };
      throw err;
    }
  }

  /** COUNT_MODE=all: every job in the client counts, whoever added it. */
  async #countAll(q) {
    const p = await this.upstream.queue({ status: "Paused", limit: PAUSED_PAGE });
    const pausedSlots = (p.slots ?? []).filter((s) => s.status === "Paused");
    const total = Number(q.noofslots_total ?? q.noofslots) || (q.slots ?? []).length;
    const pausedMb = pausedSlots.reduce((t, s) => t + (Number(s.mbleft) || 0), 0);
    // Per category: SABnzbd's cat filter narrows the slots but not the counts, so ask for a page just big enough to
    // see whether the category is full (its limit, plus room for its jobs paused by hand).
    const pausedByCat = {};
    for (const s of pausedSlots) pausedByCat[catKey(s.cat)] = (pausedByCat[catKey(s.cat)] ?? 0) + 1;
    const byCat = {};
    await Promise.all(
      Object.entries(this.cfg.categoryLimits ?? {}).map(async ([k, max]) => {
        const r = await this.upstream.queue({ cat: k, limit: String(max + (pausedByCat[k] ?? 0)) });
        byCat[k] = (r.slots ?? []).filter((s) => s.status !== "Paused" && catKey(s.cat) === k).length;
      })
    );
    return { active: Math.max(0, total - pausedSlots.length), bytesLeft: Math.max(0, (Number(q.mbleft) || 0) - pausedMb) * 1e6, byCat };
  }

  /**
   * COUNT_MODE=own: only the jobs that went through Throttlearr and are still downloading count. A backlog that was in
   * the client before (or that someone adds by hand) no longer blocks every new grab. Jobs are looked up by id, 50 at
   * a time; one that has left the queue (done, failed or deleted) stops counting for good.
   */
  async #countOwn() {
    const rows = this.store.inClient();
    const present = [];
    for (let i = 0; i < rows.length; i += 50) {
      const ids = rows.slice(i, i + 50).map((r) => r.upstream_id);
      const r = await this.upstream.queue({ nzo_ids: ids.join(","), limit: "50" });
      const found = new Set();
      for (const s of r.slots ?? []) if (ids.includes(s.nzo_id)) { found.add(s.nzo_id); present.push(s); }
      // With failover, a first client that is down answers nothing: its jobs are unknown, not gone.
      for (const id of ids) if (!found.has(id) && (!r.partial || id.startsWith("fo-"))) this.store.leftClient(id);
    }
    const working = present.filter((s) => s.status !== "Paused");
    const byCat = {};
    for (const k of Object.keys(this.cfg.categoryLimits ?? {})) byCat[k] = working.filter((s) => catKey(s.cat) === k).length;
    return { active: working.length, bytesLeft: working.reduce((t, s) => t + (Number(s.mbleft) || 0), 0) * 1e6, byCat };
  }

  async #forward(job, nzb) {
    const priority = job.priority === 2 ? 2 : this.cfg.sendPriority ?? job.priority; // a Force grab stays Force
    const common = { nzbname: job.name, cat: job.cat, priority, pp: job.pp, script: job.script };
    const res = job.kind === "url" ? await this.upstream.addUrl({ url: job.url, ...common }) : await this.upstream.addFile({ nzb, name: job.name, ...common });
    this.store.recordAdd();
    // Keep the cached reading true without asking the client again.
    if (this.measured) {
      this.measured = { ...this.measured, state: afterSend(this.measured.state, job.size, job.cat) };
      this.last = { ...this.last, active: this.measured.state.active, bytesLeft: this.measured.state.bytesLeft }; // the page's numbers too
    }
    return res;
  }

  /**
   * SPEED_ALERT_MBS: one alert when SABnzbd has downloaded slower than that for SPEED_ALERT_MIN minutes in a row
   * while it has work and is not paused, and one more when it is fast again. Every reading must be slow: one fast
   * reading starts the wait again. An idle or paused client is never slow.
   */
  watchSpeed(q, paused, now = Date.now()) {
    const min = this.cfg.speedAlertMBs;
    if (!min) return (this.slow = null);
    const mbs = (Number(q.kbpersec) || 0) / 1024;
    const busy = !paused && (Number(q.mbleft) || 0) > 0;
    if (!busy || mbs >= min) {
      if (this.slow?.alerted && busy) {
        this.store.event(null, "speed", `SABnzbd is fast again: ${mbs.toFixed(1)} MB/s`);
        this.notify.push("speed", `SABnzbd is fast again: ${mbs.toFixed(1)} MB/s`);
      }
      this.slow = null;
      return;
    }
    this.slow ??= { since: now, alerted: false };
    if (!this.slow.alerted && now - this.slow.since >= this.cfg.speedAlertMin * 60_000) {
      this.slow.alerted = true;
      const text = `SABnzbd has downloaded under ${min} MB/s for ${this.cfg.speedAlertMin} min (now ${mbs.toFixed(1)} MB/s)`;
      this.store.event(null, "speed", text);
      this.notify.push("speed", text);
      this.log("speed", text);
    }
  }

  /**
   * A new download arrives. meta: {name, cat, priority, pp, script}; payload: {nzb: Buffer} or {url}.
   * Returns the SABnzbd-style answer to give the app.
   */
  async add(meta, payload) {
    // An NZB given by URL is fetched first (outside the queue lock: an indexer may be slow), so it gets the same
    // checks and size as an upload. If the fetch fails, the URL is held and sent as it is, as before.
    if (payload.url && this.cfg.inspectUrls) {
      try {
        const got = await fetchNzb(payload.url, { maxBytes: this.cfg.maxNzbBytes, fetchFn: this.fetchFn });
        payload = { url: payload.url, nzb: got.nzb };
        if (meta.nameGuessed && got.fileName) meta = { ...meta, name: got.fileName };
        this.counters.urlFetched++;
      } catch (err) {
        this.counters.urlFetchFailed++;
        this.store.event(null, "url-fetch", `${meta.name}: could not fetch the NZB (${err.message}); the client gets the URL`);
      }
    }
    const { nameGuessed, ...clean } = meta;
    meta = clean;
    return this.#serial(async () => {
      // The same release grabbed again while the first copy is still held (an app retrying after a timeout, or two
      // apps): answer with the id already given, so it is sent once.
      const twin = meta.name && meta.name !== "download" ? this.store.heldTwin(meta.name, meta.cat) : null; // "download" = no name given
      if (twin) {
        this.counters.duplicates++;
        this.store.event(twin.id, "duplicate", `${meta.name}: already held, same id given again`);
        this.log("duplicate", meta.name);
        return { status: true, nzo_ids: [twin.id] };
      }
      // The same release already in the client's queue (grabbed before Throttlearr, or by another app): answer with
      // that job's id instead of sending it twice. A lookup failure never blocks the grab.
      if (meta.name && meta.name !== "download") {
        const inClient = await this.upstream
          .queue({ search: meta.name, limit: "20" })
          .then((q) => (q.slots ?? []).find((s) => s.filename === meta.name && (!meta.cat || catKey(s.cat) === catKey(meta.cat))))
          .catch(() => null);
        if (inClient) {
          const appId = this.store.byUpstream(inClient.nzo_id)?.id ?? inClient.nzo_id;
          this.counters.duplicates++;
          this.store.event(appId, "duplicate", `${meta.name}: already in the download client, its id given`);
          this.log("duplicate", meta.name, "already in the client");
          return { status: true, nzo_ids: [appId] };
        }
      }
      const id = newId();
      const job = { id, kind: payload.nzb ? "file" : "url", url: payload.url ?? null, size: null, state: "held", ...meta };

      // 0. The same release name was refused by the name check before (the app found it again on another indexer,
      //    which its blocklist does not cover): refuse it at once, so the app blocklists this copy too.
      //    It is judged again with today's rules against the same movie; an old refusal without the movie is not reused.
      const before = this.cfg.nameCheck === "reject" && meta.name && meta.name !== "download" ? this.store.nameRejected(meta.name) : null;
      const still = before?.name_target ? judgeRelease(meta.name, JSON.parse(before.name_target), { language: this.cfg.languageCheck }) : null;
      if (still) {
        this.counters.nameMismatch++;
        this.#refuseNew({ ...job, name_check: `warn: ${still.reason}`, name_target: before.name_target }, `Name check: ${still.reason}`, "refused before");
        return { status: true, nzo_ids: [id] };
      }

      // 1. Look inside the NZB. A bad one never reaches the client; the app is told it "failed", so it blocklists the
      //    release and searches for another (it reads the failure from the history list).
      if (payload.nzb && this.cfg.inspect) {
        const info = parseNzb(payload.nzb.toString("utf8"));
        job.size = payloadBytes(info) || null;
        const verdict = nzbVerdict(info, { minPayloadBytes: this.cfg.minPayloadBytes, rejectPassworded: this.cfg.rejectPassworded });
        if (verdict) {
          this.#refuseNew(job, verdict.reason);
          return { status: true, nzo_ids: [id] };
        }
      }

      // 2. Hold or send?
      const flags = this.flags();
      let reason = null;
      if (flags.failOpen) reason = null;
      else if (this.cfg.bypassForce && job.priority === 2) reason = null;
      else if (flags.paused) reason = "Releases are paused";
      else {
        try {
          const { state, paused } = await this.measure({ maxAgeMs: MEASURE_CACHE_MS });
          const verdict = admit({ limits: this.limits(), state, size: job.size, now: this.now(), cat: job.cat });
          if (paused) reason = "Download client is paused";
          else if (!verdict.ok) reason = verdict.reason;
          // Nobody jumps the queue, except past older jobs held only because their own (other) category is full.
          else if (this.store.inState("held").some((j) => j.replace !== "pending" && !(j.reason?.startsWith("Category ") && catKey(j.cat) !== catKey(job.cat)))) reason = "Waiting behind older held jobs";
        } catch (err) {
          reason = "Download client unreachable"; // keep it safe here until the client is back
        }
      }
      // NAME_CHECK=reject: the app writes its "grabbed" record only after this add returns, so a grab sent now could
      // never be checked. It is held, and the next pass releases it once checked (a Force grab still goes at once).
      const forced = this.cfg.bypassForce && job.priority === 2;
      if (!reason && !flags.failOpen && !forced && this.cfg.nameCheck === "reject" && appsFromConfig(this.cfg).length > 0) {
        reason = "Waiting for the name check";
        setTimeout(() => this.kick(), CHECK_SOON_MS).unref?.();
      }
      // ARTICLE_CHECK=reject: an uploaded NZB waits for its posts to be looked up on the news server.
      if (!reason && !flags.failOpen && !forced && payload.nzb && this.cfg.articleCheck === "reject" && this.cfg.nntpHost) {
        reason = "Waiting for the article check";
        setTimeout(() => this.kick(), CHECK_SOON_MS).unref?.();
      }
      if (reason && flags.dryRun) {
        this.store.event(id, "dry-run", `Would hold "${job.name}": ${reason}`);
        reason = null;
      }

      if (!reason) {
        try {
          const res = await this.#forward(job, payload.nzb);
          const upstreamId = res?.nzo_ids?.[0];
          // Remembered (under the client's own id, which the app keeps) so COUNT_MODE=own can count it.
          if (upstreamId) this.store.insertSent({ ...job, id: upstreamId }, upstreamId);
          this.counters.sent++;
          this.log("sent", job.name);
          return res;
        } catch (err) {
          reason = `Download client unreachable (${err.message})`;
        }
      }
      this.store.insert({ ...job, reason, nzb: payload.nzb ?? null });
      this.store.event(id, "held", `${job.name}: ${reason}`);
      this.log("held", job.name, reason);
      return { status: true, nzo_ids: [id] };
    });
  }

  async #release(job) {
    if (!this.store.transition(job.id, "held", "releasing")) return false; // someone else got it
    try {
      let nzb = null;
      if (job.kind === "file") {
        try {
          nzb = this.store.nzb(job.id);
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
          // The held file is gone. Retrying can never work and would block every other job, so fail this one only.
          this.store.transition(job.id, "releasing", "rejected", { reason: "Held NZB file is missing" });
          this.store.event(job.id, "error", `${job.name}: held NZB file is missing`);
          return false;
        }
      }
      const res = await this.#forward(job, nzb);
      const upstreamId = res?.nzo_ids?.[0] ?? null;
      this.store.transition(job.id, "releasing", "released", { upstream_id: upstreamId, released_at: Date.now(), reason: null, in_client: 1 });
      this.store.dropNzb(job.id);
      this.store.event(job.id, "released", job.name);
      this.counters.released++;
      this.log("released", job.name);
      return true;
    } catch (err) {
      this.store.transition(job.id, "releasing", "held", { reason: `Release failed: ${err.message}` });
      this.store.event(job.id, "error", `${job.name}: ${err.message}`);
      throw err;
    }
  }

  /**
   * A restart or crash can leave a job "releasing". Find out whether the client got it: search its queue and its
   * history by name (the whole queue, not a first page; and the history, as a small job may already be done).
   */
  async #recover() {
    const stuck = this.store.inState("releasing");
    for (const j of stuck) {
      const q = await this.upstream.queue({ search: j.name, limit: "100" });
      let found = (q.slots ?? []).find((s) => s.filename === j.name && !this.store.byUpstream(s.nzo_id))?.nzo_id;
      if (!found) {
        const h = await this.upstream.history({ search: j.name, limit: "100" });
        found = (h.slots ?? []).find((s) => s.name === j.name && !this.store.byUpstream(s.nzo_id))?.nzo_id;
      }
      if (found) {
        this.store.transition(j.id, "releasing", "released", { upstream_id: found, released_at: Date.now(), reason: null, in_client: 1 });
        this.store.dropNzb(j.id);
      } else this.store.transition(j.id, "releasing", "held");
    }
  }

  // ---- refusing, and replacing what was refused ------------------------------------------------------------------
  #canReplace() {
    return this.cfg.replaceRefused && appsFromConfig(this.cfg).length > 0;
  }

  /** A new grab is refused. With REPLACE_REFUSED it is kept (never sent) until a replacement has been looked for. */
  #refuseNew(job, reason, note = null) {
    this.counters.rejected++;
    this.log("rejected", job.name, reason);
    if (this.#canReplace()) {
      this.store.insert({ ...job, state: "held", reason: `${reason}. Looking for another release`, refused: reason, replace: "pending" });
      this.store.event(job.id, "rejected", `${job.name}: ${note ? `${note} (${reason})` : reason}; looking for another release`);
      return;
    }
    this.store.insert({ ...job, state: "rejected", reason });
    this.store.event(job.id, "rejected", `${job.name}: ${note ? `${note} (${reason})` : reason}`);
    this.notify.push("rejected", `Refused ${job.name}: ${reason}`);
  }

  /** A held grab is refused (name check). */
  #refuseHeld(j, reason) {
    this.counters.rejected++;
    if (this.#canReplace()) {
      this.store.update(j.id, { reason: `${reason}. Looking for another release`, refused: reason, replace: "pending" });
      this.store.event(j.id, "rejected", `${j.name}: ${reason}; looking for another release`);
      return;
    }
    if (!this.store.transition(j.id, "held", "rejected", { reason })) return;
    this.store.dropNzb(j.id);
    this.store.event(j.id, "rejected", `${j.name}: ${reason}`);
    this.notify.push("rejected", `Refused ${j.name}: ${reason}`);
  }

  /** Report a refused job failed to the app (it blocklists the release), with a note on what replaced it. */
  #finishRefused(j, note, key = null, replaced = null, outcome = "done") {
    const reason = `${j.refused ?? j.reason}${note ? ` (${note})` : ""}`;
    const fields = { reason, replace: replaced ? "replaced" : outcome, replace_key: key ?? j.replace_key ?? null, replace_with: replaced };
    if (!this.store.transition(j.id, "held", "rejected", fields)) return;
    this.store.dropNzb(j.id);
    this.store.event(j.id, replaced ? "replaced" : "rejected", `${j.name}: ${reason}`);
    this.notify.push(replaced ? "replaced" : "rejected", `Refused ${j.name}: ${reason}`);
  }

  /**
   * Replace refused grabs. For each one: find the app that grabbed it, ask that app for its search results for the
   * same movie, episode, season or album, pick the first release the app accepts that Throttlearr would not refuse,
   * and tell the app to grab it (so the app tracks and imports it as its own grab). Only then is the refused job
   * reported failed, so the app's own "redownload failed" search finds the replacement already in its queue.
   * Runs in the background (a search takes 20-60 s); a second call while one runs waits for it.
   */
  replaceRefused() {
    if (this.replacing) return this.replacing;
    const run = async () => {
      const apps = appsFromConfig(this.cfg);
      const todo = this.store.inState("held").filter((j) => j.replace === "pending").slice(0, REPLACE_BATCH);
      for (const j of todo) {
        if (!this.#canReplace()) {
          this.#finishRefused(j, null);
          continue;
        }
        await this.#replaceOne(j, apps).catch((err) => {
          this.log("replace", j.name, err.message);
          this.#replaceTry(j, `replacement failed: ${err.message}`);
        });
      }
    };
    // .finally runs later, never before this.replacing is set (a pass with nothing to do ends at once).
    this.replacing = run().finally(() => {
      this.replacing = null;
    });
    return this.replacing;
  }

  #replaceTry(j, why) {
    const tries = j.replace_tries + 1;
    this.store.update(j.id, { replace_tries: tries });
    if (tries >= REPLACE_TRIES) this.#finishRefused(j, why);
  }

  async #replaceOne(j, apps) {
    const grab = await findGrab(apps, j.id, { fetchFn: this.fetchFn, log: this.log });
    if (!grab) return this.#replaceTry(j, "no app has a record of this grab, so no replacement");
    const what = searchFor(grab.records);
    if (!what) return this.#finishRefused(j, "no replacement: cannot tell what it was grabbed for");
    const key = `${grab.app.name}:${what.key}`;
    this.store.update(j.id, { replace_key: key });
    const done = this.store.replacedSince(key, Date.now() - 24 * HOUR);
    if (done >= REPLACE_PER_DAY) return this.#finishRefused(j, `no replacement: already replaced ${done} times today`, key);
    const refused = new Set([j.name, ...this.store.refusedNames(key)]);
    // A replacement for this target is already on its way (and was not refused itself): do not grab another.
    const last = this.store.lastReplacement(key, Date.now() - 24 * HOUR);
    if (last && !refused.has(last.replace_with)) return this.#finishRefused(j, `no new search: ${last.replace_with} is already on its way`, key);
    if (this.store.searchedEmptySince(key, Date.now() - EMPTY_WAIT_MS)) return this.#finishRefused(j, "no new search: nothing passed a few hours ago", key);
    const target = targetFromRecord(grab.records[0]);
    // A replacement must also pass the name and language checks, or it would only be refused in turn. The app's
    // search results carry the languages it read from each name.
    const check = (r) => !(target && this.cfg.nameCheck !== "off" && judgeRelease(r.title, { ...target, langs: langNames(r.languages) }, { language: this.cfg.languageCheck }));
    const releases = await searchReleases(grab.app, what.query, { fetchFn: this.fetchFn });
    const pick = pickRelease(releases, { refused, check });
    if (!pick) return this.#finishRefused(j, `no replacement: ${grab.app.name} found no other release that passes`, key, null, "empty");
    await grabRelease(grab.app, pick, { fetchFn: this.fetchFn });
    this.counters.replaced++;
    this.log("replaced", j.name, "with", pick.title);
    this.#finishRefused(j, `${grab.app.name} grabbed ${pick.title} instead`, key, pick.title);
  }

  /** The periodic pass: expire old jobs, then release what the rules allow. */
  /**
   * Name check: look up each new held job in Radarr's history (by the id Throttlearr gave it) and compare the release
   * name with the movie. Runs outside the queue lock and never blocks a release on an error: a failed lookup only
   * counts as a try. Jobs sent straight to the client are not held, so they are not checked.
   */
  async checkNames() {
    const cfg = this.cfg;
    const apps = appsFromConfig(cfg);
    if (cfg.nameCheck === "off" || !apps.length) return;
    // In reject mode, jobs only warned about earlier (the mode was warn then) are checked again, so they are refused.
    const again = (j) => cfg.nameCheck === "reject" && j.name_check?.startsWith("warn");
    const todo = this.store.inState("held").filter((j) => j.replace !== "pending" && ((j.name_check === null && j.name_tries < NAME_TRIES) || again(j))).slice(0, NAME_BATCH);
    for (const j of todo) {
      const found = await findGrab(apps, j.id, { fetchFn: this.fetchFn, log: this.log, timeoutMs: NAME_TIMEOUT_MS });
      const grab = found?.records[0] ?? null; // music (Lidarr) has no target: it passes at once
      // A record that points at a movie or series without carrying it (the app ignored includeMovie/includeSeries)
      // cannot be judged: it counts as a try, so it never passes unchecked.
      const bare = grab && ((grab.movieId && !grab.movie) || ((grab.seriesId || grab.episodeId) && !grab.series && !grab.episode));
      if (!grab || bare) {
        const tries = j.name_tries + 1;
        this.store.update(j.id, { name_tries: tries, ...(tries >= NAME_TRIES ? { name_check: "none" } : {}) });
        continue;
      }
      const keys = grabKeys(grab);
      if (keys) this.store.update(j.id, { media_keys: keys });
      if (this.#dropSuperseded(j, found)) continue;
      const target = targetFromRecord(grab);
      const verdict = sizeVerdict(j, grab, cfg.sizeCheck) ?? judgeRelease(j.name, target, { language: cfg.languageCheck });
      if (!verdict) {
        this.store.update(j.id, { name_check: "ok", name_tries: j.name_tries + 1 });
        continue;
      }
      if ((verdict.kind === "size" ? cfg.sizeCheck : cfg.nameCheck) === "reject") {
        this.store.update(j.id, { name_check: `warn: ${verdict.reason}`, name_target: JSON.stringify(target) });
        this.counters.nameMismatch++;
        this.#refuseHeld(j, verdict.kind === "size" ? verdict.reason : `Name check: ${verdict.reason}`);
      } else {
        this.store.update(j.id, { name_check: `warn: ${verdict.reason}`, name_tries: j.name_tries + 1, name_target: JSON.stringify(target) });
        this.store.event(j.id, "name-check", `${j.name}: ${verdict.reason}`);
        this.counters.nameMismatch++;
        this.notify.push("name-check", `Name check: ${j.name}: ${verdict.reason}`);
      }
    }
  }

  /**
   * ARTICLE_CHECK: look up a sample of each held NZB's posts on the news server (one connection for the pass).
   * reject: a release whose sample is mostly gone is refused (the app grabs another); warn: noted only.
   */
  async checkArticles() {
    const cfg = this.cfg;
    if (cfg.articleCheck === "off" || !cfg.nntpHost) return;
    const todo = this.store
      .inState("held")
      .filter((j) => j.replace !== "pending" && j.kind === "file" && j.article_check === null && j.article_tries < ARTICLE_TRIES)
      .slice(0, ARTICLE_BATCH);
    if (!todo.length) return;
    const failed = (j, err) => {
      const tries = j.article_tries + 1;
      this.store.update(j.id, { article_tries: tries, ...(tries >= ARTICLE_TRIES ? { article_check: `none: ${err.message}` } : {}) });
    };
    const client = this.nntp();
    try {
      await client.connect();
    } catch (err) {
      this.log("articles", err.message);
      for (const j of todo) failed(j, err);
      await client.close().catch(() => {});
      return;
    }
    try {
      for (const j of todo) {
        const nzb = this.store.hasNzb(j.id) ? this.store.nzb(j.id) : null;
        if (!nzb) {
          this.store.update(j.id, { article_check: "none" });
          continue;
        }
        let r;
        try {
          r = await sampleNzb(nzb.toString("utf8"), client, cfg.articleSample);
        } catch (err) {
          this.log("articles", j.name, err.message);
          failed(j, err);
          break; // the connection is in an unknown state: the rest wait for the next pass
        }
        if (!r) {
          this.store.update(j.id, { article_check: "none" });
          continue;
        }
        const v = articleVerdict(r);
        if (!v) {
          this.store.update(j.id, { article_check: `ok ${r.missing}/${r.checked}` });
          continue;
        }
        this.store.update(j.id, { article_check: `warn: ${v.reason}` });
        if (cfg.articleCheck === "reject") this.#refuseHeld(j, v.reason);
        else {
          this.store.event(j.id, "articles", `${j.name}: ${v.reason}`);
          this.notify.push("articles", `${j.name}: ${v.reason}`);
        }
      }
    } finally {
      await client.close().catch(() => {});
    }
  }

  /**
   * The app grabbed the same movie or episode again while an older grab of it is still held here: it picked a better
   * release (an app grabs again only to upgrade), so only the newest is kept. Returns true when j itself was dropped.
   */
  #dropSuperseded(j, found) {
    const what = searchFor(found.records);
    if (!what) return false;
    const key = `${found.app.name}:${what.key}`;
    this.store.update(j.id, { target_key: key });
    if (!this.cfg.dropSuperseded) return false;
    const same = this.store.inState("held").filter((o) => o.target_key === key && o.replace !== "pending" && !o.refused);
    if (same.length < 2) return false;
    const newest = same.reduce((a, b) => (b.created > a.created ? b : a));
    let self = false;
    for (const o of same) {
      if (o === newest || !this.store.transition(o.id, "held", "removed", { reason: `Superseded: ${found.app.name} grabbed ${newest.name}` })) continue;
      this.store.dropNzb(o.id);
      this.store.event(o.id, "superseded", `${o.name}: ${found.app.name} grabbed ${newest.name} instead`);
      this.log("superseded", o.name, "by", newest.name);
      if (o.id === j.id) self = true;
    }
    return self;
  }

  /**
   * STUCK_HOURS: a job sent to SABnzbd whose bytes left have not moved for that long, while SABnzbd downloaded at least
   * a GB of other work meanwhile, is deleted there and reported failed to the app (blocklist and a new search).
   * Progress is kept in memory: after a restart every job starts a new wait, so a restart never fails a job early.
   */
  async watchStuck(now = Date.now()) {
    const hours = this.cfg.stuckHours;
    if (!hours) return;
    if (this.stuckAt && now - this.stuckAt < STUCK_EVERY_MS) return;
    this.stuckAt = now;
    this.progress ??= new Map();
    const q = await this.upstream.queue({ limit: "1" });
    if (q.paused === true || q.paused === "True") return;
    const queueLeft = Number(q.mbleft) || 0;
    const rows = this.store.inClient();
    for (let i = 0; i < rows.length; i += 50) {
      const part = rows.slice(i, i + 50);
      const r = await this.upstream.queue({ nzo_ids: part.map((x) => x.upstream_id).join(","), limit: "50" });
      for (const s of r.slots ?? []) {
        const row = part.find((x) => x.upstream_id === s.nzo_id);
        if (!row || s.status === "Paused") continue; // paused by hand: someone's choice
        const left = Number(s.mbleft) || 0;
        const p = this.progress.get(s.nzo_id);
        if (!p || p.left !== left) {
          this.progress.set(s.nzo_id, { left, since: now, queueLeft });
          continue;
        }
        if (now - p.since < hours * HOUR || p.queueLeft - queueLeft < STUCK_QUEUE_MB) continue;
        const reason = `Stuck in SABnzbd: no progress in ${hours} h while other jobs downloaded`;
        await this.upstream.call({ mode: "queue", name: "delete", value: s.nzo_id, del_files: "1" });
        this.store.update(row.id, { state: "rejected", reason, in_client: 0, released_at: now });
        this.progress.delete(s.nzo_id);
        this.store.event(row.id, "stuck", `${s.filename}: ${reason}`);
        this.notify.push("stuck", `${s.filename}: ${reason}`);
        this.log("stuck", s.filename);
      }
    }
  }

  async tick() {
    await this.checkNames().catch((err) => this.log("name-check", err.message));
    await this.checkArticles().catch((err) => this.log("articles", err.message));
    this.replaceRefused().catch((err) => this.log("replace", err.message));
    await this.watchStuck().catch((err) => this.log("stuck", err.message));
    await this.seerr?.refresh();
    return this.#serial(async () => {
      const now = Date.now();
      if (this.cfg.maxHeldMs > 0) {
        for (const j of this.store.inState("held")) {
          if (now - j.held_at > this.cfg.maxHeldMs) {
            this.store.transition(j.id, "held", "expired", { reason: "Held longer than MAX_HELD_HOURS" });
            this.store.dropNzb(j.id);
            this.store.event(j.id, "expired", j.name);
            this.counters.expired++;
            this.notify.push("expired", `Gave up on ${j.name}: held longer than MAX_HELD_HOURS`);
          }
        }
      }
      this.store.prune(now);
      this.#heldAlert();
      try {
        await this.#recover();
        const held = this.store.inState("held").filter((j) => j.replace !== "pending"); // refused ones are never sent
        const flags = this.flags();
        if (!held.length) {
          if (!flags.failOpen) await this.measure().catch(() => {}); // keep the health numbers fresh
          return;
        }
        const setReason = (j, reason) => j.reason !== reason && this.store.update(j.id, { reason });
        if (flags.paused && !flags.failOpen) return held.forEach((j) => setReason(j, "Releases are paused"));
        // Fail-open and dry-run both mean "act as if the gate were not there".
        if (flags.failOpen || flags.dryRun) {
          for (const j of held.sort((a, b) => a.held_at - b.held_at)) await this.#release(j).catch((e) => this.log("release-error", j.name, e.message));
          return;
        }
        const { state, paused } = await this.measure();
        if (paused) return held.forEach((j) => setReason(j, "Download client is paused"));
        // With NAME_CHECK=reject a job is not released before its check has run (or given up after NAME_TRIES).
        const waitName = this.cfg.nameCheck === "reject" && appsFromConfig(this.cfg).length > 0;
        const nameDone = (j) => !waitName || (j.name_check !== null && !j.name_check.startsWith("warn")) || (j.name_check === null && j.name_tries >= NAME_TRIES);
        // With ARTICLE_CHECK=reject a held NZB is not sent before its posts were looked up (or the server failed 3 times).
        const waitArticles = this.cfg.articleCheck === "reject" && Boolean(this.cfg.nntpHost);
        const articlesDone = (j) => !waitArticles || j.kind !== "file" || j.article_check !== null || j.article_tries >= ARTICLE_TRIES;
        const ready = held.filter((j) => nameDone(j) && articlesDone(j));
        for (const j of held) if (!nameDone(j)) setReason(j, "Waiting for the name check");
        else if (!articlesDone(j)) setReason(j, "Waiting for the article check");
        const view = ready.map((j) => ({ id: j.id, size: j.size, cat: j.cat, boost: j.boost, requested: this.requested(j), priority: j.priority === -100 ? 0 : j.priority, heldAt: j.held_at }));
        const { selected, waiting } = selectReleases(view, { limits: this.limits(), state, now: this.now(), fairShare: this.cfg.fairShare });
        const byId = new Map(held.map((j) => [j.id, j]));
        for (const [id, reason] of waiting) setReason(byId.get(id), reason);
        for (const s of selected) {
          const j = byId.get(s.id);
          await this.#release(j).catch((e) => this.log("release-error", j.name, e.message));
        }
      } catch (err) {
        for (const j of this.store.inState("held")) if (j.replace !== "pending" && j.reason !== "Download client unreachable") this.store.update(j.id, { reason: "Download client unreachable" });
        this.log("tick-error", err.message);
      }
    });
  }

  /** One alert when the held count reaches ALERT_HELD, and another only after it has dropped below it. */
  #heldAlert() {
    const max = this.cfg.alertHeld;
    if (!max) return;
    const n = this.store.heldCount();
    if (n >= max && !this.heldAlerted) {
      this.heldAlerted = true;
      this.notify.push("held-high", `${n} jobs are held (alert at ${max})`);
    } else if (n < max) this.heldAlerted = false;
  }

  // ---- actions from the web page --------------------------------------------------------------------------------
  releaseNow(id) {
    return this.#serial(async () => {
      const j = this.store.get(id);
      if (!j || j.state !== "held") return false;
      return this.#release(j);
    });
  }
  /**
   * The app asks to retry a job that failed here (expired, or removed from history). If Throttlearr still has what it
   * needs to send it (the URL, the held NZB, or a new NZB given with the retry), it goes back to the hold and is
   * released by the normal rules. A job rejected for its content is not retried: the same NZB would fail again.
   */
  retry(id, nzb = null) {
    const j = this.store.get(id);
    if (!j) return { status: false, error: "No such job" };
    if (j.state === "held" || j.state === "releasing") return { status: true, nzo_id: id };
    if (j.state === "rejected" && !nzb) return { status: false, error: `Rejected by Throttlearr (${j.reason ?? "bad NZB"}); retrying the same NZB cannot help` };
    if (j.kind === "file" && !nzb && !this.store.hasNzb(id)) return { status: false, error: "Throttlearr no longer has this NZB; search for the release again" };
    if (nzb && this.cfg.inspect) {
      const info = parseNzb(nzb.toString("utf8"));
      const verdict = nzbVerdict(info, { minPayloadBytes: this.cfg.minPayloadBytes, rejectPassworded: this.cfg.rejectPassworded });
      if (verdict) return { status: false, error: `Rejected by Throttlearr (${verdict.reason})` };
      this.store.update(id, { size: payloadBytes(info) || j.size });
    }
    if (!this.store.transition(id, j.state, "held", { reason: "Retried", held_at: Date.now(), upstream_id: null, released_at: null })) return { status: false, error: "Job changed, try again" };
    if (nzb) this.store.saveNzb(id, nzb);
    this.store.event(id, "retry", j.name);
    this.log("retry", j.name);
    this.kick();
    return { status: true, nzo_id: id };
  }
  boost(id) {
    const j = this.store.get(id);
    if (!j || j.state !== "held") return false;
    this.store.update(id, { boost: j.boost + 1 });
    this.store.event(id, "boost", j.name);
    return true;
  }
  remove(id) {
    const ok = this.store.transition(id, "held", "removed", { reason: "Removed" });
    if (ok) {
      this.store.dropNzb(id);
      this.store.event(id, "removed", id);
    }
    return ok;
  }

  kick() {
    if (this.stopped) return;
    setImmediate(() => this.tick().catch(() => {}));
  }
  start() {
    this.timer = setInterval(() => this.tick().catch(() => {}), this.cfg.tickMs);
    this.timer.unref?.();
    this.kick();
  }
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }
}
