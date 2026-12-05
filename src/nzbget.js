// NZBGet behind Throttlearr (UPSTREAM_TYPE=nzbget). The apps still talk SABnzbd to Throttlearr; this class answers
// the same calls as Upstream (upstream.js) by translating them to NZBGet's JSON-RPC API, so the engine and the SABnzbd
// front work unchanged. Ids: NZBGet's NZBID, as text.

const PRIORITY_TO_NZBGET = { "-100": 0, "-2": 0, "-1": -50, 0: 0, 1: 50, 2: 900 };
const priorityText = (p) => (p >= 900 ? "Force" : p >= 50 ? "High" : p <= -50 ? "Low" : "Normal");
const human = (mb) => (mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Number(mb).toFixed(1)} MB`);

/** NZBGet group status -> SABnzbd queue status. */
function queueStatus(g) {
  const s = String(g.Status ?? "");
  if (s.startsWith("PAUSED")) return "Paused";
  if (s === "DOWNLOADING" || s === "FETCHING") return "Downloading";
  if (s.startsWith("PP_") || s === "LOADING_PARS" || s === "VERIFYING_SOURCES" || s === "REPAIRING" || s === "UNPACKING") return "Extracting";
  return "Queued";
}

/** NZBGet history status ("SUCCESS/ALL", "FAILURE/PAR", "DELETED/MANUAL") -> SABnzbd, or null to leave it out. */
function historyStatus(h) {
  const s = String(h.Status ?? "");
  if (s.startsWith("SUCCESS")) return "Completed";
  if (s.startsWith("FAILURE") || s.startsWith("WARNING")) return "Failed";
  return null; // deleted by hand or as a duplicate: SABnzbd forgets those, so the apps never see them
}

export class NzbgetUpstream {
  constructor({ url, user = "", password = "", timeoutMs = 15_000, fetchFn = fetch }) {
    this.url = url;
    this.user = user;
    this.password = password;
    this.timeoutMs = timeoutMs;
    this.fetchFn = fetchFn;
    this.kind = "nzbget";
  }

  async rpc(method, params = [], timeoutMs = this.timeoutMs) {
    const headers = { "content-type": "application/json" };
    if (this.user || this.password) headers.authorization = `Basic ${Buffer.from(`${this.user}:${this.password}`).toString("base64")}`;
    const res = await this.fetchFn(`${this.url}/jsonrpc`, { method: "POST", headers, body: JSON.stringify({ method, params }), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`NZBGet answered HTTP ${res.status}`);
    const body = await res.json();
    if (body.error) throw Object.assign(new Error(`NZBGet: ${body.error.message ?? body.error}`), { sabError: String(body.error.message ?? body.error) });
    return body.result;
  }

  /** Same shape as SABnzbd's mode=queue: slots plus totals, filtered and paged the way SABnzbd does it. */
  async queue(params = {}) {
    const [groups, status] = await Promise.all([this.rpc("listgroups", [0]), this.rpc("status")]);
    let slots = groups.map((g, index) => {
      const mb = Number(g.FileSizeMB) || 0;
      const left = Number(g.RemainingSizeMB) || 0;
      return {
        index,
        nzo_id: String(g.NZBID),
        filename: g.NZBName,
        cat: g.Category || "*",
        status: queueStatus(g),
        priority: priorityText(Number(g.MaxPriority) || 0),
        mb: mb.toFixed(2),
        mbleft: left.toFixed(2),
        size: human(mb),
        sizeleft: human(left),
        percentage: String(mb > 0 ? Math.floor(((mb - left) / mb) * 100) : 0),
        timeleft: "0:00:00",
        labels: [],
      };
    });
    const total = slots.length;
    const totalMb = slots.reduce((t, s) => t + Number(s.mb), 0);
    const leftMb = slots.reduce((t, s) => t + Number(s.mbleft), 0);
    if (params.nzo_ids) { const ids = new Set(String(params.nzo_ids).split(",")); slots = slots.filter((s) => ids.has(s.nzo_id)); }
    const cat = params.cat || params.category;
    if (cat && cat !== "*") slots = slots.filter((s) => s.cat === cat);
    if (params.search) { const q = String(params.search).toLowerCase(); slots = slots.filter((s) => s.filename.toLowerCase().includes(q)); }
    if (params.status) slots = slots.filter((s) => s.status === params.status);
    const matching = slots.length;
    const start = Number(params.start) || 0;
    const limit = Number(params.limit) || 0;
    slots = limit ? slots.slice(start, start + limit) : slots.slice(start);
    const paused = Boolean(status.DownloadPaused);
    return {
      status: paused ? "Paused" : leftMb > 0 ? "Downloading" : "Idle",
      paused,
      kbpersec: String(((Number(status.DownloadRate) || 0) / 1024).toFixed(2)),
      speed: human((Number(status.DownloadRate) || 0) / 1e6),
      mb: totalMb.toFixed(2),
      mbleft: leftMb.toFixed(2),
      noofslots: matching,
      noofslots_total: total,
      slots,
    };
  }

  /** Same shape as SABnzbd's mode=history. */
  async history(params = {}) {
    const items = await this.rpc("history", [false]);
    let slots = items
      .map((h) => ({ h, status: historyStatus(h) }))
      .filter((x) => x.status)
      .map(({ h, status }) => ({
        nzo_id: String(h.NZBID),
        name: h.Name,
        nzb_name: h.NZBFilename ?? `${h.Name}.nzb`,
        category: h.Category || "*",
        status,
        fail_message: status === "Failed" ? `NZBGet: ${h.Status}` : "",
        bytes: Math.round((Number(h.FileSizeMB) || 0) * 1e6),
        size: human(Number(h.FileSizeMB) || 0),
        storage: h.FinalDir || h.DestDir || "",
        path: h.FinalDir || h.DestDir || "",
        completed: Number(h.HistoryTime) || 0,
        download_time: Number(h.DownloadTimeSec) || 0,
        postproc_time: Number(h.PostTotalTimeSec) || 0,
      }));
    if (params.nzo_ids) { const ids = new Set(String(params.nzo_ids).split(",")); slots = slots.filter((s) => ids.has(s.nzo_id)); }
    if (params.category && params.category !== "*") slots = slots.filter((s) => s.category === params.category);
    if (params.search) { const q = String(params.search).toLowerCase(); slots = slots.filter((s) => s.name.toLowerCase().includes(q)); }
    if (params.failed_only === "1") slots = slots.filter((s) => s.status === "Failed");
    const count = slots.length;
    const start = Number(params.start) || 0;
    const limit = Number(params.limit) || 0;
    return { noofslots: count, slots: limit ? slots.slice(start, start + limit) : slots.slice(start) };
  }

  async #append(content, { name, nzbname, cat, priority }) {
    const p = PRIORITY_TO_NZBGET[String(priority ?? 0)] ?? 0;
    const paused = String(priority) === "-2";
    const file = `${nzbname || name || "download"}.nzb`;
    const id = await this.rpc("append", [file, content, cat ?? "", p, false, paused, "", 0, "SCORE", []], 60_000);
    if (!(Number(id) > 0)) throw Object.assign(new Error("NZBGet did not take the NZB"), { sabError: "NZBGet did not take the NZB" });
    return { status: true, nzo_ids: [String(id)] };
  }

  addFile({ nzb, name, nzbname, cat, priority }) {
    return this.#append(Buffer.from(nzb).toString("base64"), { name, nzbname, cat, priority });
  }

  addUrl({ url, nzbname, cat, priority }) {
    return this.#append(url, { name: "download", nzbname, cat, priority }); // NZBGet fetches a URL given as content
  }

  /** Retry a failed history job: NZBGet downloads it again under the same id. */
  async retry({ value }) {
    const ok = await this.rpc("editqueue", ["HistoryRedownload", "", [Number(value)]]);
    if (!ok) throw Object.assign(new Error("NZBGet could not retry it"), { sabError: "NZBGet could not retry it" });
    return { status: true, nzo_id: String(value) };
  }

  /** The SABnzbd calls the engine and the front make with mode=queue|history and a name. */
  async call(params) {
    const ids = async (value, from) => {
      if (value !== "all") return String(value).split(",").filter(Boolean).map(Number);
      return from === "history" ? (await this.rpc("history", [false])).map((h) => h.NZBID) : (await this.rpc("listgroups", [0])).map((g) => g.NZBID);
    };
    if (params.mode === "queue") {
      const cmd = { delete: "GroupFinalDelete", pause: "GroupPause", resume: "GroupResume", priority: "GroupSetPriority" }[params.name];
      if (!cmd) throw Object.assign(new Error(`not supported with NZBGet: queue ${params.name}`), { sabError: "not supported" });
      const arg = cmd === "GroupSetPriority" ? String(PRIORITY_TO_NZBGET[String(params.value2)] ?? 0) : "";
      const list = await ids(params.value, "queue");
      if (list.length) await this.rpc("editqueue", [cmd, arg, list]);
      return { status: true, nzo_ids: list.map(String) };
    }
    if (params.mode === "history" && params.name === "delete") {
      const list = await ids(params.value, "history");
      if (list.length) await this.rpc("editqueue", [params.del_files === "1" ? "HistoryFinalDelete" : "HistoryDelete", "", list]);
      return { status: true };
    }
    throw Object.assign(new Error(`not supported with NZBGet: ${params.mode}`), { sabError: "not supported" });
  }

  /** The read-only SABnzbd calls the front passes through (version, config, categories), answered from NZBGet. */
  async raw(params) {
    const body = await this.#rawBody(params);
    return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify(body)) };
  }

  async #rawBody(params) {
    switch (params.mode) {
      case "version":
        return { version: "4.3.3" }; // the apps check for a recent SABnzbd; NZBGet itself has no such number
      case "auth":
        return { auth: "apikey" };
      case "get_cats":
        return { categories: ["*", ...(await this.#categories())] };
      case "get_config": {
        const conf = await this.#config();
        const cats = (await this.#categories()).map((name, i) => ({ name, order: i, pp: "", script: "Default", dir: conf[`Category${i + 1}.DestDir`] ?? "", priority: -100 }));
        return { config: { misc: { complete_dir: conf.DestDir ?? "", download_dir: conf.InterDir ?? "", enable_tv_sorting: 0, enable_movie_sorting: 0, pre_check: 0, history_retention: "" }, categories: [{ name: "*", order: 0, pp: "3", script: "Default", dir: "", priority: 0 }, ...cats], sorters: [] } };
      }
      case "fullstatus":
      case "qstatus": {
        const s = await this.rpc("status");
        return { status: { paused: Boolean(s.DownloadPaused), kbpersec: ((Number(s.DownloadRate) || 0) / 1024).toFixed(2), diskspace1: ((Number(s.FreeDiskSpaceMB) || 0) / 1000).toFixed(2) } };
      }
      case "server_stats":
        return { total: 0, month: 0, week: 0, day: 0, servers: {} };
      case "get_scripts":
        return { scripts: ["None"] };
      default:
        return { status: false, error: "not supported with NZBGet" };
    }
  }

  async #config() {
    const list = await this.rpc("config");
    return Object.fromEntries(list.map((o) => [o.Name, o.Value]));
  }

  async #categories() {
    const conf = await this.#config();
    const out = [];
    for (let i = 1; conf[`Category${i}.Name`] !== undefined; i++) if (conf[`Category${i}.Name`]) out.push(conf[`Category${i}.Name`]);
    return out;
  }
}
