// The engine decides, for every new download, "send it to the client now" or "keep it here", and later releases
// held ones when the rules say there is room. The rules themselves are in rules.js; this file does the I/O around them.
import { statfsSync } from "node:fs";
import { admit, selectReleases, afterSend } from "./rules.js";
import { parseNzb, payloadBytes, nzbVerdict } from "./nzb.js";
import { newId } from "./store.js";

const HOUR = 3_600_000;
const MEASURE_CACHE_MS = 5_000; // a burst of grabs (a season search) reuses one reading of the client
const PAUSED_PAGE = "1000";

function diskFree(path) {
  try {
    const s = statfsSync(path);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null; // unknown never blocks
  }
}

export class Engine {
  constructor({ cfg, store, upstream, now = () => new Date(), freeBytes = diskFree, log = () => {} }) {
    Object.assign(this, { cfg, store, upstream, now, freeBytes, log });
    this.chain = Promise.resolve();
    this.last = { ok: null, error: null, active: 0, bytesLeft: null, paused: false, at: 0 };
    this.timer = null;
    this.measured = null; // {state, paused, at}: the last reading, reused for MEASURE_CACHE_MS by add()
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
    return { maxActive: c.maxActive, maxActiveBytes: c.maxActiveBytes, addsPerHour: c.addsPerHour, minFreeBytes: c.minFreeBytes, windows: c.windows };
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
      const [q, p] = await Promise.all([this.upstream.queue({ limit: "1" }), this.upstream.queue({ status: "Paused", limit: PAUSED_PAGE })]);
      const pausedSlots = (p.slots ?? []).filter((s) => s.status === "Paused");
      const total = Number(q.noofslots_total ?? q.noofslots) || (q.slots ?? []).length;
      const pausedMb = pausedSlots.reduce((t, s) => t + (Number(s.mbleft) || 0), 0);
      const state = {
        active: Math.max(0, total - pausedSlots.length),
        bytesLeft: Math.max(0, (Number(q.mbleft) || 0) - pausedMb) * 1e6,
        addsLastHour: this.store.addsSince(Date.now() - HOUR),
        freeBytes: this.cfg.minFreeBytes !== null ? this.freeBytes(this.cfg.downloadPath) : null,
      };
      const paused = q.paused === true || q.paused === "True";
      this.last = { ok: true, error: null, active: state.active, bytesLeft: state.bytesLeft, paused, at: Date.now() };
      this.measured = { state, paused, at: Date.now() };
      return this.measured;
    } catch (err) {
      this.measured = null;
      this.last = { ...this.last, ok: false, error: err.message, at: Date.now() };
      throw err;
    }
  }

  async #forward(job, nzb) {
    const common = { nzbname: job.name, cat: job.cat, priority: job.priority, pp: job.pp, script: job.script };
    const res = job.url ? await this.upstream.addUrl({ url: job.url, ...common }) : await this.upstream.addFile({ nzb, name: job.name, ...common });
    this.store.recordAdd();
    // Keep the cached reading true without asking the client again.
    if (this.measured) this.measured = { ...this.measured, state: afterSend(this.measured.state, job.size) };
    return res;
  }

  /**
   * A new download arrives. meta: {name, cat, priority, pp, script}; payload: {nzb: Buffer} or {url}.
   * Returns the SABnzbd-style answer to give the app.
   */
  add(meta, payload) {
    return this.#serial(async () => {
      // The same release grabbed again while the first copy is still held (an app retrying after a timeout, or two
      // apps): answer with the id already given, so it is sent once.
      const twin = meta.name && meta.name !== "download" ? this.store.heldTwin(meta.name, meta.cat) : null; // "download" = no name given
      if (twin) {
        this.store.event(twin.id, "duplicate", `${meta.name}: already held, same id given again`);
        this.log("duplicate", meta.name);
        return { status: true, nzo_ids: [twin.id] };
      }
      const id = newId();
      const job = { id, kind: payload.url ? "url" : "file", url: payload.url ?? null, size: null, state: "held", ...meta };

      // 1. Look inside the NZB. A bad one never reaches the client; the app is told it "failed", so it blocklists the
      //    release and searches for another (it reads the failure from the history list).
      if (payload.nzb && this.cfg.inspect) {
        const info = parseNzb(payload.nzb.toString("utf8"));
        job.size = payloadBytes(info) || null;
        const verdict = nzbVerdict(info, { minPayloadBytes: this.cfg.minPayloadBytes, rejectPassworded: this.cfg.rejectPassworded });
        if (verdict) {
          this.store.insert({ ...job, state: "rejected", reason: verdict.reason });
          this.store.event(id, "rejected", `${job.name}: ${verdict.reason}`);
          this.log("rejected", job.name, verdict.reason);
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
          const verdict = admit({ limits: this.limits(), state, size: job.size, now: this.now() });
          if (paused) reason = "Download client is paused";
          else if (!verdict.ok) reason = verdict.reason;
          else if (this.store.heldCount() > 0) reason = "Waiting behind older held jobs"; // nobody jumps the queue
        } catch (err) {
          reason = "Download client unreachable"; // keep it safe here until the client is back
        }
      }
      if (reason && flags.dryRun) {
        this.store.event(id, "dry-run", `Would hold "${job.name}": ${reason}`);
        reason = null;
      }

      if (!reason) {
        try {
          const res = await this.#forward(job, payload.nzb);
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
      this.store.transition(job.id, "releasing", "released", { upstream_id: upstreamId, released_at: Date.now(), reason: null });
      this.store.dropNzb(job.id);
      this.store.event(job.id, "released", job.name);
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
        this.store.transition(j.id, "releasing", "released", { upstream_id: found, released_at: Date.now(), reason: null });
        this.store.dropNzb(j.id);
      } else this.store.transition(j.id, "releasing", "held");
    }
  }

  /** The periodic pass: expire old jobs, then release what the rules allow. */
  tick() {
    return this.#serial(async () => {
      const now = Date.now();
      if (this.cfg.maxHeldMs > 0) {
        for (const j of this.store.inState("held")) {
          if (now - j.held_at > this.cfg.maxHeldMs) {
            this.store.transition(j.id, "held", "expired", { reason: "Held longer than MAX_HELD_HOURS" });
            this.store.dropNzb(j.id);
            this.store.event(j.id, "expired", j.name);
          }
        }
      }
      this.store.prune(now);
      try {
        await this.#recover();
        const held = this.store.inState("held");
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
        const view = held.map((j) => ({ id: j.id, size: j.size, boost: j.boost, priority: j.priority === -100 ? 0 : j.priority, heldAt: j.held_at }));
        const { selected, waiting } = selectReleases(view, { limits: this.limits(), state, now: this.now() });
        const byId = new Map(held.map((j) => [j.id, j]));
        for (const [id, reason] of waiting) setReason(byId.get(id), reason);
        for (const s of selected) {
          const j = byId.get(s.id);
          await this.#release(j).catch((e) => this.log("release-error", j.name, e.message));
        }
      } catch (err) {
        for (const j of this.store.inState("held")) if (j.reason !== "Download client unreachable") this.store.update(j.id, { reason: "Download client unreachable" });
        this.log("tick-error", err.message);
      }
    });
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
    setImmediate(() => this.tick().catch(() => {}));
  }
  start() {
    this.timer = setInterval(() => this.tick().catch(() => {}), this.cfg.tickMs);
    this.timer.unref?.();
    this.kick();
  }
  stop() {
    clearInterval(this.timer);
  }
}
