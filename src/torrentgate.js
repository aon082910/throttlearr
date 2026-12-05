// Stage 2 of the torrent gate: hold torrents while the torrent client is full, and release them in order.
// The apps keep seeing a held torrent in the list (as queued, under the hash they worked out themselves), so they
// wait for it as they would for a torrent queued in the client.
import { magnetInfo, torrentInfo } from "./torrent.js";
import { appsFromConfig, findGrab, torrentQueue, removeFromQueue } from "./apps.js";
import { judgeRelease, targetFromRecord } from "./namecheck.js";
import { nzbVerdict } from "./nzb.js";

const MEASURE_CACHE_MS = 5_000;
// States of a torrent that is still downloading (it takes a slot). Finished (*UP), stopped and broken ones do not.
const ACTIVE = new Set(["downloading", "forcedDL", "metaDL", "forcedMetaDL", "stalledDL", "queuedDL", "checkingDL", "allocating", "moving"]);
// Calls that only change a torrent: answered here for a held one, passed on for the rest.
const PER_HASH = new Set(["setShareLimits", "topPrio", "bottomPrio", "increasePrio", "decreasePrio", "setForceStart", "setForcestart", "pause", "resume", "stop", "start", "addTags", "removeTags", "setCategory", "filePrio", "setSuperSeeding", "setDownloadLimit", "setUploadLimit", "setSequentialDownload", "toggleSequentialDownload", "toggleFirstLastPiecePrio"]);
const ETA_NONE = 8640000; // what qBittorrent sends for "no estimate"
const CHECK_SOON_MS = 5_000; // a torrent held for the name check is looked up this soon (the app has written its record)
const NAME_TRIES = 3; // lookups before a torrent no app has a record of is let go unchecked
const NAME_TIMEOUT_MS = 5_000;
const REFUSE_TRIES = 10; // queue lookups (one per pass) before a refused torrent the app does not list is just dropped
const WAIT_NAME = "Waiting for the name check";

export class TorrentGate {
  constructor({ cfg, store, upstream, log = () => {}, now = () => Date.now(), fetchFn = fetch }) {
    this.cfg = cfg;
    this.fetchFn = fetchFn;
    this.soonTimer = null;
    this.stopped = false;
    this.store = store;
    this.upstream = upstream;
    this.log = log;
    this.now = now;
    this.measured = null;
    this.chain = Promise.resolve();
    this.savePath = null;
  }

  // One decision at a time: two adds arriving together must not both take the same free slot.
  #serial(fn) {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  async #json(path, search = "") {
    const r = await this.upstream.call("GET", path, search, { accept: "application/json" });
    if (r.status !== 200) throw new Error(`torrent client answered ${r.status} for ${path}`);
    return JSON.parse(r.body.toString() || "null");
  }

  /** The client's torrents: {n: still downloading, hashes}, read at most every few seconds. */
  async #client({ fresh = false } = {}) {
    if (!fresh && this.measured && this.now() - this.measured.at < MEASURE_CACHE_MS) return this.measured;
    const list = (await this.#json("torrents/info")) ?? [];
    this.measured = { at: this.now(), n: list.filter((t) => ACTIVE.has(t.state)).length, hashes: new Set(list.map((t) => String(t.hash).toLowerCase())) };
    return this.measured;
  }
  async active(opts) {
    return (await this.#client(opts)).n;
  }

  /** Where the client saves, for held torrents in the list (the app checks the path once the torrent is done). */
  async #savePath() {
    if (this.savePath === null) {
      try { this.savePath = (await this.#json("app/preferences"))?.save_path ?? ""; } catch { return ""; }
    }
    return this.savePath;
  }

  /** With NAME_CHECK=reject and an app set, every new torrent waits for its check (it cannot be taken back once sent). */
  #waitName() {
    return this.cfg.nameCheck === "reject" && appsFromConfig(this.cfg).length > 0;
  }

  /** Why a new torrent must wait now, or null to send it on. */
  async #holdReason() {
    const max = this.cfg.torrentMaxActive;
    if (max) {
      if (this.store.heldTorrents().length) return "Waiting behind older held torrents";
      const n = await this.active();
      if (n >= max) return `Torrent client has ${n} of ${max} downloading`;
    }
    return this.#waitName() ? WAIT_NAME : null;
  }

  #fileVerdict(file) {
    try {
      return nzbVerdict({ files: torrentInfo(file).files, password: null }, { minPayloadBytes: this.cfg.minPayloadBytes });
    } catch {
      return null;
    }
  }

  /** Run a pass soon (a torrent held for its name check), once. */
  #soon() {
    if (this.soonTimer || this.stopped) return;
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      this.tick().catch((err) => this.log("torrents", err.message));
    }, CHECK_SOON_MS);
    this.soonTimer.unref?.();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.soonTimer);
  }

  /**
   * torrents/add. form: the parsed form (FormData). Returns null to pass the add on as it came, or the answer.
   * Only an add whose hash is known (a magnet, or a .torrent file) is held; a plain http link is passed on.
   */
  add(form) {
    return this.#serial(async () => {
      const links = String(form.get("urls") ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const files = form.getAll("torrents").filter((f) => typeof f !== "string");
      const items = [];
      for (const link of links) {
        const m = magnetInfo(link);
        if (!m) return null; // an http link: the client fetches it, so there is no hash to hold it under
        items.push({ hash: m.hash, name: m.name ?? m.hash, size: null, link });
      }
      for (const f of files) {
        const file = Buffer.from(await f.arrayBuffer());
        let t;
        try { t = torrentInfo(file); } catch { return null; } // let the client say what is wrong with it
        items.push({ hash: t.hash, name: t.name ?? t.hash, size: t.bytes, file, fileName: f.name || `${t.hash}.torrent` });
      }
      if (!items.length) return null;
      const fields = {};
      for (const [k, v] of form) if (typeof v === "string" && k !== "urls") fields[k] = v;
      // A .torrent file lists its files: the NZB checks run on that list (a program inside, nothing to watch). A
      // refused one is held, never sent, and removed through the app like a name check refusal.
      const bad = this.cfg.inspect ? items.filter((it) => it.file && (it.verdict = this.#fileVerdict(it.file))) : [];
      if (bad.length) {
        for (const it of items) {
          const why = it.verdict?.reason ?? "Added together with a refused torrent";
          this.store.holdTorrent({ ...it, cat: fields.category ?? null, fields, reason: it.verdict ? `${why}. Removing it through the app` : why });
          if (it.verdict) this.store.updateTorrent(it.hash, { refused: why, name_check: `warn: ${why}` });
          this.store.event(null, it.verdict ? "rejected" : "held", `torrent ${it.name}: ${why}`);
          this.log(it.verdict ? "rejected" : "held", `torrent ${it.name}`, why);
        }
        this.#soon();
        return { status: 200, type: "text/plain; charset=UTF-8", body: Buffer.from("Ok.") };
      }
      let reason;
      try {
        // Already in the client (added there before): the client answers for it, not a held copy.
        if (this.cfg.torrentMaxActive && items.some((it) => this.measured?.hashes?.has(it.hash))) return null;
        if (this.cfg.torrentMaxActive) {
          const c = await this.#client();
          if (items.some((it) => c.hashes.has(it.hash))) return null;
        }
        reason = await this.#holdReason();
      } catch (err) {
        reason = `Torrent client unreachable (${err.message})`;
      }
      if (!reason) {
        this.measured = null;
        return null;
      }
      for (const it of items) {
        this.store.holdTorrent({ ...it, cat: fields.category ?? null, fields, reason });
        this.store.event(null, "held", `torrent ${it.name}: ${reason}`);
        this.log("held", `torrent ${it.name}`, reason);
      }
      if (this.#waitName()) this.#soon();
      return { status: 200, type: "text/plain; charset=UTF-8", body: Buffer.from("Ok.") };
    });
  }

  /** A held torrent in the qBittorrent list's shape: queued, nothing downloaded. */
  async #row(t) {
    const save = await this.#savePath();
    const size = t.size ?? 0;
    return {
      hash: t.hash, name: t.name, size, total_size: size, progress: 0, dlspeed: 0, upspeed: 0, eta: ETA_NONE,
      state: "queuedDL", category: t.cat ?? "", tags: "", save_path: save, content_path: save, root_path: "",
      ratio: 0, ratio_limit: -2, seeding_time: 0, seeding_time_limit: -2, inactive_seeding_time_limit: -2,
      amount_left: size, completed: 0, downloaded: 0, added_on: Math.floor(t.created / 1000), completion_on: 0,
      num_seeds: 0, num_leechs: 0, priority: 0, force_start: false, last_activity: 0, magnet_uri: t.link ?? "",
    };
  }

  /** torrents/info: the client's answer plus held torrents (same category filter, and hashes filter). */
  async list(clientRows, search) {
    const q = new URLSearchParams(search);
    const cat = q.get("category");
    const hashes = q.get("hashes")?.toLowerCase().split("|");
    const held = this.store.heldTorrents().filter((t) => (cat === null || (t.cat ?? "") === cat) && (!hashes || hashes.includes(t.hash)));
    const mine = new Set(held.map((t) => t.hash));
    return [...(clientRows ?? []).filter((r) => !mine.has(String(r.hash).toLowerCase())), ...(await Promise.all(held.map((t) => this.#row(t))))];
  }

  heldOne(hash) {
    const t = hash && this.store.torrent(hash);
    return t?.state === "held" ? t : null;
  }

  async properties(t) {
    return { hash: t.hash, name: t.name, save_path: await this.#savePath(), seeding_time: 0, total_size: t.size ?? 0, addition_date: Math.floor(t.created / 1000) };
  }

  files(t) {
    const file = t.link ? null : this.store.torrentFile(t.hash);
    if (!file) return [];
    try {
      return torrentInfo(file).files.map((f, index) => ({ index, name: f.name, size: f.bytes, progress: 0, priority: 1, is_seed: false }));
    } catch {
      return [];
    }
  }

  /**
   * A call that names torrents (hashes=a|b|c). Held ones are dealt with here; returns the hashes left for the
   * client (null = none left, answer here).
   */
  perHash(path, form) {
    if (!PER_HASH.has(path) && path !== "delete") return { rest: form.get("hashes") };
    const all = String(form.get("hashes") ?? "");
    if (all === "all") return { rest: all };
    const rest = [];
    for (const h of all.split("|").filter(Boolean)) {
      const t = this.heldOne(h);
      if (!t) { rest.push(h); continue; }
      if (path === "delete") {
        this.store.endTorrent(t.hash, "removed", "Removed by the app while held");
        this.store.event(null, "removed", `torrent ${t.name}: removed by the app while held`);
      } else if (path === "setCategory") this.store.setTorrentCat(t.hash, form.get("category") ?? null);
    }
    return { rest: rest.length ? rest.join("|") : null };
  }

  /** Sends one held torrent to the client, with the add form it came with. */
  async #release(t) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(JSON.parse(t.fields || "{}"))) fd.append(k, v);
    if (t.link) fd.append("urls", t.link);
    else {
      const file = this.store.torrentFile(t.hash);
      if (!file) {
        this.store.endTorrent(t.hash, "removed", "Its .torrent file is missing");
        return;
      }
      fd.append("torrents", new Blob([file]), t.file_name ?? `${t.hash}.torrent`);
    }
    const req = new Response(fd);
    const r = await this.upstream.call("POST", "torrents/add", "", { "content-type": req.headers.get("content-type") }, Buffer.from(await req.arrayBuffer()));
    const text = r.body.toString().trim();
    // "Fails." or a 4xx: the client will not take this torrent, now or later. A 5xx may pass: tried again later.
    if (text === "Fails." || (r.status >= 400 && r.status < 500)) throw Object.assign(new Error(`torrent client refused it (${r.status} ${text.slice(0, 80)})`), { refused: true });
    if (r.status !== 200) throw new Error(`torrent client answered ${r.status} ${text.slice(0, 80)}`);
    this.store.endTorrent(t.hash, "released");
    this.store.event(null, "released", `torrent ${t.name}`);
    this.log("released", `torrent ${t.name}`);
  }

  /**
   * Name and language check: look each held torrent up in the apps' history (Radarr and Sonarr use the info-hash, in
   * upper case, as the download id) and judge its name against what it was grabbed for. A refused one is removed
   * through the app (blocklisted, so the app searches again); it never reaches the torrent client.
   */
  checkNames() {
    // One pass at a time: a pass run soon after an add and the periodic one must not look up or refuse twice.
    this.checking ??= this.#checkNames().finally(() => { this.checking = null; });
    return this.checking;
  }

  async #checkNames() {
    const cfg = this.cfg;
    const apps = appsFromConfig(cfg);
    const queues = new Map(); // app name -> its torrent queue, read once a pass
    for (const t of this.store.heldTorrents().filter((x) => x.refused)) {
      if (!apps.length) {
        // No app to tell: dropped here; the app sees it leave the list.
        this.store.endTorrent(t.hash, "removed", `${t.refused} (no app set to blocklist it)`);
        continue;
      }
      await this.#refuse(t, apps, queues).catch((err) => this.log("torrent-refuse", t.name, err.message));
    }
    if (cfg.nameCheck === "off" || !apps.length) return;
    for (const t of this.store.heldTorrents()) {
      if (t.refused) continue;
      if (t.name_check !== null || t.name_tries >= NAME_TRIES) continue;
      const found = await findGrab(apps, t.hash.toUpperCase(), { fetchFn: this.fetchFn, log: this.log, timeoutMs: NAME_TIMEOUT_MS });
      const rec = found?.records[0] ?? null;
      const bare = rec && ((rec.movieId && !rec.movie) || ((rec.seriesId || rec.episodeId) && !rec.series && !rec.episode));
      if (!rec || bare) {
        const tries = t.name_tries + 1;
        this.store.updateTorrent(t.hash, { name_tries: tries, ...(tries >= NAME_TRIES ? { name_check: "none" } : {}) });
        continue;
      }
      const verdict = judgeRelease(t.name, targetFromRecord(rec), { language: cfg.languageCheck });
      if (!verdict) {
        this.store.updateTorrent(t.hash, { name_check: "ok", name_tries: t.name_tries + 1 });
        continue;
      }
      this.store.updateTorrent(t.hash, { name_check: `warn: ${verdict.reason}`, name_tries: t.name_tries + 1 });
      if (cfg.nameCheck !== "reject") {
        this.store.event(null, "name-check", `torrent ${t.name}: ${verdict.reason}`);
        continue;
      }
      const reason = `Name check: ${verdict.reason}`;
      this.store.updateTorrent(t.hash, { refused: reason, reason: `${reason}. Removing it through ${found.app.name}` });
      this.log("rejected", `torrent ${t.name}`, reason);
      await this.#refuse({ ...t, refused: reason }, [found.app], queues).catch((err) => this.log("torrent-refuse", t.name, err.message));
    }
  }

  /** Ask the app to remove a refused torrent from its queue as failed (it blocklists it and searches again). */
  async #refuse(t, apps, queues) {
    for (const app of apps) {
      if (!queues.has(app.name)) queues.set(app.name, await torrentQueue(app, { fetchFn: this.fetchFn }));
      const ids = queues.get(app.name).get(t.hash) ?? [];
      if (!ids.length) continue;
      await removeFromQueue(app, ids, { fetchFn: this.fetchFn });
      this.store.endTorrent(t.hash, "removed", `${t.refused}; ${app.name} blocklisted it and searches again`);
      this.store.event(null, "rejected", `torrent ${t.name}: ${t.refused}; ${app.name} blocklisted it`);
      return;
    }
    // The app lists its download clients' torrents about once a minute: it may not show this one yet.
    const tries = t.refuse_tries + 1;
    this.store.updateTorrent(t.hash, { refuse_tries: tries });
    if (tries >= REFUSE_TRIES) {
      this.store.endTorrent(t.hash, "removed", `${t.refused} (no app listed it in its queue, so it was not blocklisted)`);
      this.store.event(null, "rejected", `torrent ${t.name}: ${t.refused}`);
    }
  }

  /** The periodic pass: check names, then release held torrents, oldest first, while the client has room. */
  async tick() {
    await this.checkNames().catch((err) => this.log("torrent-name-check", err.message));
    return this.#serial(async () => {
      const waitName = this.#waitName();
      // Refused ones are on their way out; with reject on, unchecked ones wait for their check.
      const held = this.store.heldTorrents().filter((t) => !t.refused && !(waitName && t.name_check === null && t.name_tries < NAME_TRIES));
      if (!held.length) return;
      const max = this.cfg.torrentMaxActive;
      let n;
      try {
        n = max ? await this.active({ fresh: true }) : 0;
      } catch (err) {
        for (const t of held) this.store.setTorrentReason(t.hash, `Torrent client unreachable (${err.message})`);
        return;
      }
      const inClient = this.measured?.hashes ?? new Set();
      for (const t of held) {
        if (inClient.has(t.hash)) {
          // Added to the client some other way meanwhile: nothing left to send.
          this.store.endTorrent(t.hash, "released", "Already in the torrent client");
          continue;
        }
        if (max && n >= max) {
          this.store.setTorrentReason(t.hash, `Torrent client has ${n} of ${max} downloading`);
          continue;
        }
        try {
          await this.#release(t);
          n++;
        } catch (err) {
          this.log("release-error", `torrent ${t.name}`, err.message);
          if (err.refused) {
            // Dropped, so it does not block the ones behind it. (The app is not told yet: torrents are not refused
            // through the app until the name check covers them.)
            this.store.endTorrent(t.hash, "removed", `Not sent: ${err.message}`);
            this.store.event(null, "rejected", `torrent ${t.name}: ${err.message}`);
            continue;
          }
          this.store.setTorrentReason(t.hash, err.message);
          return; // the client is having trouble: keep the order and try again next pass
        }
      }
      this.measured = null;
    });
  }
}
