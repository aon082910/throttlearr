// Failover (FAILOVER_URL): a second download client for when the first cannot be reached. Both answer the same calls
// (Upstream for SABnzbd, NzbgetUpstream for NZBGet); this class answers them too, over both clients, so the engine
// and the SABnzbd front need no change.
//
// - New jobs go to the first client. When it has been unreachable for FAILOVER_AFTER_MIN, they go to the second.
// - Queue and history are the two clients' lists, one after the other. The second client's ids carry a "fo-" prefix,
//   so a later call (delete, retry, a lookup by id) reaches the client that has the job.
// - strict (the front the apps read): while the first client is down, the queue read fails, as it would without
//   failover, so the apps keep their view of its jobs instead of seeing them vanish. lenient (the engine): the second
//   client's list alone, so the engine can count and send while the first is down.
import { Upstream } from "./upstream.js";
import { NzbgetUpstream } from "./nzbget.js";

export const FO = "fo-";
const isFo = (id) => String(id).startsWith(FO);
const strip = (id) => String(id).slice(FO.length);
const isDown = (err) => !err?.sabError; // the client answered with an error of its own: it is up

/** One download client from its settings: SABnzbd (default) or NZBGet. */
export function makeClient({ type = "sabnzbd", url, apiKey = "", user = "", password = "" }) {
  return type === "nzbget" ? new NzbgetUpstream({ url, user, password }) : new Upstream({ url, apiKey });
}

export class FailoverUpstream {
  constructor({ primary, backup, afterMs = 5 * 60_000, now = () => Date.now(), log = () => {} }) {
    Object.assign(this, { primary, backup, afterMs, now, log });
    this.downSince = null;
  }

  /** The client new jobs go to now. */
  get onBackup() {
    return this.downSince !== null && this.now() - this.downSince >= this.afterMs;
  }

  #primaryOk() {
    if (this.downSince !== null) this.log("failover", "first download client is back: new jobs go to it again");
    this.downSince = null;
  }

  #primaryFailed(err) {
    if (!isDown(err)) return;
    if (this.downSince === null) {
      this.downSince = this.now();
      this.log("failover", `first download client unreachable (${err.message}); new jobs go to the second one after ${Math.round(this.afterMs / 60_000)} min`);
    }
  }

  async #primary(fn) {
    try {
      const r = await fn(this.primary);
      this.#primaryOk();
      return r;
    } catch (err) {
      this.#primaryFailed(err);
      throw err;
    }
  }

  async #backupOrEmpty(fn, empty) {
    try {
      return await fn(this.backup);
    } catch {
      return empty; // a second client that is down too has nothing to add
    }
  }

  /** The two views; both share the state above. */
  view(strict) {
    const self = this;
    return {
      kind: "failover",
      queue: (p) => self.queue(p, strict),
      history: (p) => self.history(p, strict),
      addFile: (a) => self.add("addFile", a),
      addUrl: (a) => self.add("addUrl", a),
      retry: (a) => self.retry(a),
      call: (p, o) => self.call(p, o),
      raw: (p) => self.raw(p),
    };
  }

  /** Split an id list ("a,fo-b") into the two clients' lists. */
  #split(value) {
    const ids = String(value ?? "").split(",").filter(Boolean);
    return { first: ids.filter((i) => !isFo(i)), second: ids.filter(isFo).map(strip) };
  }

  async #merged(kind, params, strict) {
    const emptyQ = { slots: [], noofslots: 0, noofslots_total: 0, mb: "0", mbleft: "0" };
    let first = null;
    let firstErr = null;
    const ids = params.nzo_ids ? this.#split(params.nzo_ids) : null;
    const start = Number(params.start) || 0;
    const limit = Number(params.limit) || 0;
    // The first client's page, then the second client's jobs from where the first ran out.
    if (!ids || ids.first.length) {
      try {
        first = await this.#primary((c) => c[kind]({ ...params, ...(ids ? { nzo_ids: ids.first.join(",") } : {}) }));
      } catch (err) {
        if (strict || !isDown(err)) throw err;
        firstErr = err;
      }
    }
    first ??= { ...emptyQ };
    const firstCount = Number(first.noofslots ?? first.slots?.length) || 0;
    const room = limit ? limit - (first.slots?.length ?? 0) : 0;
    let second = { ...emptyQ };
    if (!ids || ids.second.length) {
      const p2 = { ...params, ...(ids ? { nzo_ids: ids.second.join(",") } : {}), start: String(Math.max(0, start - firstCount)), limit: String(limit ? Math.max(1, room) : 0) };
      second = await this.#backupOrEmpty((c) => c[kind](p2), second);
      if (limit && room <= 0) second = { ...second, slots: [] }; // asked only for its totals
    }
    const tag = (s) => ({ ...s, nzo_id: FO + s.nzo_id });
    const out = {
      ...second,
      ...first,
      slots: [...(first.slots ?? []), ...(second.slots ?? []).map(tag)],
      noofslots: firstCount + (Number(second.noofslots ?? second.slots?.length) || 0),
    };
    if (kind === "queue") {
      out.noofslots_total = (Number(first.noofslots_total) || 0) + (Number(second.noofslots_total) || 0);
      out.mb = String((Number(first.mb) || 0) + (Number(second.mb) || 0));
      out.mbleft = String((Number(first.mbleft) || 0) + (Number(second.mbleft) || 0));
      if (firstErr) out.paused = second.paused ?? false;
    }
    if (firstErr) out.partial = true; // the first client's jobs are unknown, not gone
    return out;
  }

  queue(params = {}, strict = true) {
    return this.#merged("queue", params, strict);
  }

  history(params = {}, strict = true) {
    return this.#merged("history", params, strict);
  }

  async add(method, args) {
    const toBackup = async () => {
      const r = await this.backup[method](args);
      return { ...r, nzo_ids: (r.nzo_ids ?? []).map((i) => FO + i) };
    };
    if (this.onBackup) return toBackup();
    try {
      return await this.#primary((c) => c[method](args));
    } catch (err) {
      if (this.onBackup) return toBackup();
      throw err;
    }
  }

  retry(args) {
    if (isFo(args.value)) return this.backup.retry({ ...args, value: strip(args.value) }).then((r) => ({ ...r, nzo_id: FO + r.nzo_id }));
    return this.#primary((c) => c.retry(args));
  }

  async call(params, opts) {
    if (params.value === "all") {
      const r = await this.#primary((c) => c.call(params, opts));
      await this.#backupOrEmpty((c) => c.call(params, opts), null);
      return r;
    }
    const { first, second } = this.#split(params.value);
    let r = { status: true };
    if (first.length) r = await this.#primary((c) => c.call({ ...params, value: first.join(",") }, opts));
    if (second.length) await this.backup.call({ ...params, value: second.join(",") }, opts);
    return r;
  }

  async raw(params) {
    try {
      return await this.#primary((c) => c.raw(params));
    } catch (err) {
      if (!isDown(err)) throw err;
      return this.backup.raw(params);
    }
  }
}
