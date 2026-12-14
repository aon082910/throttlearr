import { orderHeld } from "./rules.js";
import { MediaCheck } from "./mediacheck.js";
// The front door: what Sonarr, Radarr and friends see. It speaks the SABnzbd API (GET/POST /api?mode=...).
// Only the calls the apps really use are implemented; a short list of read-only calls is passed to the real SABnzbd.
//
// The one trick: a held job has an id Throttlearr invented. Once released, the real client gives it a different id.
// We remember the pair, and swap ids in both directions, so the app sees the SAME id for the job from start to finish.

const PRIORITY_TEXT = { "-100": "Default", "-2": "Paused", "-1": "Low", "0": "Normal", "1": "High", "2": "Force" };
const mb = (b) => ((b ?? 0) / 1e6).toFixed(2);
const human = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${(b / 1e6).toFixed(1)} MB`);
const PASS_MODES = new Set(["version", "get_cats", "get_config", "fullstatus", "qstatus", "auth", "server_stats", "get_scripts"]);
const json = (obj, status = 200) => ({ status, type: "application/json", body: Buffer.from(JSON.stringify(obj)) });
// A delete in a queue of thousands of jobs can take SABnzbd a minute; the apps wait about 100 s for an answer.
const DELETE_TIMEOUT_MS = 90_000;

export function createSabHandler({ engine, store, upstream, cfg, getApiKey }) {
  const media = new MediaCheck({ engine, store, upstream, cfg });

  /** held-id -> real id (only for released jobs); anything else is already a real id or a local one */
  const toUpstream = (id) => {
    const j = store.get(id);
    return j?.upstream_id ?? id;
  };
  const toApp = (upstreamId) => store.byUpstream(upstreamId)?.id ?? upstreamId;
  /** The app deleted these from the client: the id link of a released job is no longer needed and may be pruned. */
  const forgetReleased = (ids) => {
    for (const id of ids) if (store.get(id)?.state === "released") store.update(id, { state: "removed" });
  };

  const heldSlot = (j, index) => ({
    index,
    nzo_id: j.id,
    filename: j.name,
    cat: j.cat ?? "*",
    status: "Queued", // the apps treat Queued as "waiting", not stalled, so they do not retry or blocklist
    priority: PRIORITY_TEXT[String(j.priority)] ?? "Normal",
    size: human(j.size ?? 0),
    sizeleft: human(j.size ?? 0),
    mb: mb(j.size),
    mbleft: mb(j.size),
    percentage: "0",
    timeleft: "0:00:00",
    labels: j.position ? ["THROTTLED", `Position ${j.position}`] : ["THROTTLED"],
    unpackopts: j.pp ?? "3",
    script: j.script ?? "None",
  });

  const failedSlot = (j) => ({
    nzo_id: j.id,
    name: j.name,
    nzb_name: `${j.name}.nzb`,
    category: j.cat ?? "*",
    status: "Failed",
    fail_message: j.reason ?? "Rejected by Throttlearr",
    bytes: j.size ?? 0,
    size: human(j.size ?? 0),
    storage: "",
    path: "",
    completed: Math.floor((j.released_at ?? j.created) / 1000),
    download_time: 0,
    postproc_time: 0,
    action_line: "",
    report: "",
    script: "None",
    script_line: "",
    pp: "D",
    md5sum: "",
    url_info: "",
    meta: null,
    series: null,
    has_rating: false,
    loaded: false,
    retry: 0,
    stage_log: [],
  });

  const pageOf = (q, defLimit = 0) => ({
    start: Math.max(0, Number(q.start) || 0),
    limit: q.limit === undefined || q.limit === "" ? defLimit : Math.max(0, Number(q.limit) || 0), // 0 = everything
  });
  /** The app's own filters, applied to Throttlearr's own jobs the way SABnzbd applies them to its jobs. */
  const matches = (q) => {
    const cat = q.cat || q.category;
    const ids = q.nzo_ids ? new Set(String(q.nzo_ids).split(",")) : null;
    const search = q.search ? String(q.search).toLowerCase() : null;
    return (j) => (!cat || cat === "*" || String(j.cat ?? "*") === cat) && (!ids || ids.has(j.id)) && (!search || j.name.toLowerCase().includes(search));
  };

  async function queue(q) {
    // Pass the app's own paging through: Sonarr and Radarr ask for the whole queue (limit=0), and a cap here would
    // hide jobs beyond it, so the apps would lose track of them.
    const paging = {};
    for (const k of ["start", "limit", "nzo_ids", "cat", "category", "search"]) if (q[k] !== undefined && q[k] !== "") paging[k] = q[k];
    if (paging.nzo_ids) paging.nzo_ids = paging.nzo_ids.split(",").map(toUpstream).join(",");
    // If the client cannot be reached, say so (the handler turns the throw into a SABnzbd error). Answering with only
    // the held jobs would make every released job vanish from the app's view.
    const real = await upstream.queue(paging);
    const slots = (real.slots ?? []).map((s) => ({ ...s, nzo_id: toApp(s.nzo_id) }));
    // Held jobs in the order they will be released; the label tells the app (and anyone reading SABnzbd's API) the place.
    const heldRows = orderHeld(
      store.inState("held").map((j) => ({ ...j, boost: j.boost ?? 0, requested: engine.requested(j), heldAt: j.held_at, priority: j.priority === -100 ? 0 : j.priority, rawPriority: j.priority })),
      { fairShare: cfg.fairShare },
    ).map((j, i) => ({ ...j, priority: j.rawPriority, position: i + 1 }));
    const heldMatch = heldRows.filter(matches(q));
    // One list: the client's matching jobs, then the held ones. A page is a window on that list, so every job is on
    // exactly one page and the counts are the same whichever page is asked for.
    const { start, limit } = pageOf(q);
    const realCount = Number(real.noofslots ?? slots.length) || 0;
    const room = limit ? limit - slots.length : Infinity;
    const from = Math.max(0, start - realCount);
    const held = room > 0 ? heldMatch.slice(from, from + room).map((j, i) => heldSlot(j, start + slots.length + i)) : [];
    const heldBytes = heldRows.reduce((t, j) => t + (j.size ?? 0), 0);
    const mbleft = Number(real.mbleft ?? 0) + heldBytes / 1e6;
    const total = Number(real.mb ?? 0) + heldBytes / 1e6;
    return json({
      queue: {
        ...real,
        mb: total.toFixed(2),
        mbleft: mbleft.toFixed(2),
        size: human(total * 1e6),
        sizeleft: human(mbleft * 1e6),
        noofslots: realCount + heldMatch.length,
        noofslots_total: Number(real.noofslots_total ?? realCount) + heldRows.length,
        slots: [...slots, ...held],
      },
    });
  }

  async function history(q) {
    // One list: Throttlearr's own failed jobs (newest first), then the client's history; a page is a window on it.
    const local = store.inState("rejected", "expired").filter(matches(q)).sort((a, b) => b.created - a.created);
    const { start, limit } = pageOf(q, 60);
    const localPage = local.slice(start, limit ? start + limit : undefined);
    const realLimit = limit ? limit - localPage.length : 0;
    const params = { start: String(Math.max(0, start - local.length)), limit: String(limit && realLimit === 0 ? 1 : realLimit) };
    for (const k of ["category", "search", "failed_only"]) if (q[k] !== undefined && q[k] !== "") params[k] = q[k];
    if (q.nzo_ids) params.nzo_ids = String(q.nzo_ids).split(",").map(toUpstream).join(",");
    const real = await upstream.history(params); // unreachable: an error, as for the queue
    const theirs = limit && realLimit === 0 ? [] : (real.slots ?? []).map((s) => ({ ...media.review(s), nzo_id: toApp(s.nzo_id) }));
    const realCount = Number(real.noofslots ?? (real.slots ?? []).length) || 0;
    return json({ history: { ...real, noofslots: local.length + realCount, slots: [...localPage.map(failedSlot), ...theirs] } });
  }

  async function queueAction(q) {
    const ids = String(q.value ?? "").split(",").filter(Boolean);
    const mine = ids.filter((id) => store.get(id)?.state === "held");
    const theirs = ids.filter((id) => !mine.includes(id)).map(toUpstream);
    if (q.name === "delete") {
      if (q.value === "all") {
        for (const j of store.inState("held")) engine.remove(j.id);
        return json(await upstream.call({ mode: "queue", name: "delete", value: "all", del_files: q.del_files ?? "1" }, { timeoutMs: DELETE_TIMEOUT_MS }));
      }
      mine.forEach((id) => engine.remove(id));
      if (theirs.length) await upstream.call({ mode: "queue", name: "delete", value: theirs.join(","), del_files: q.del_files ?? "1" }, { timeoutMs: DELETE_TIMEOUT_MS });
      forgetReleased(ids);
      return json({ status: true, nzo_ids: ids });
    }
    // pause / resume / priority on a held job has nothing to do at the client; on a real job it is forwarded.
    if (!theirs.length) return json({ status: true });
    return json(await upstream.call({ mode: "queue", name: q.name, value: theirs.join(","), ...(q.value2 ? { value2: q.value2 } : {}) }));
  }

  async function historyAction(q) {
    if (q.name !== "delete") return json({ status: true });
    const ids = String(q.value ?? "").split(",").filter(Boolean);
    const theirs = [];
    for (const id of ids) {
      const j = store.get(id);
      if (j && ["rejected", "expired", "removed"].includes(j.state)) store.update(id, { state: "removed" });
      else theirs.push(toUpstream(id));
    }
    if (q.value === "all" || q.value === "failed") {
      store.inState("rejected", "expired").forEach((j) => store.update(j.id, { state: "removed" }));
      return json(await upstream.call({ mode: "history", name: "delete", value: q.value, del_files: q.del_files ?? "0" }));
    }
    if (!theirs.length) return json({ status: true });
    const res = await upstream.call({ mode: "history", name: "delete", value: theirs.join(","), del_files: q.del_files ?? "0" });
    forgetReleased(ids);
    return json(res);
  }

  /**
   * mode=retry: the app retries a failed download. A job that failed here is retried by Throttlearr itself; a job the
   * real client failed is retried there under its real id, and if the client gives the retry a new id the pair is
   * updated, so the app keeps seeing the id it already knows.
   */
  async function retry(q, nzb) {
    const id = String(q.value ?? "");
    if (!id) return json({ status: false, error: "No job given" });
    const j = store.get(id);
    if (j) store.update(j.id, { media_check: null, media_seen: null }); // a retried download is checked again
    if (j && j.state !== "released") return json(engine.retry(id, nzb));
    const res = await upstream.retry({ value: toUpstream(id), password: q.password, nzb });
    const newId = res?.nzo_id ?? null;
    if (j && newId && newId !== j.upstream_id) store.update(j.id, { upstream_id: newId, in_client: 1 });
    return json({ ...res, ...(newId ? { nzo_id: toApp(newId) } : {}) });
  }

  /**
   * @param {Record<string,string>} q   merged query + form fields
   * @param {Buffer|null} nzb           the uploaded file, for mode=addfile
   */
  async function handle(q, nzb) {
    if (q.apikey !== getApiKey()) {
      // SABnzbd answers a bad key with a plain error object; version and auth are open in the real thing.
      if (q.mode !== "version" && q.mode !== "auth") return json({ status: false, error: "API Key Incorrect" }, 200);
    }
    const nameOf = (s) => (s || "").replace(/\.nzb$/i, "");
    const meta = () => ({
      name: nameOf(q.nzbname),
      cat: q.cat && q.cat !== "*" ? q.cat : null,
      priority: q.priority !== undefined && q.priority !== "" ? Number(q.priority) : 0,
      pp: q.pp ?? null,
      script: q.script ?? null,
    });
    try {
      switch (q.mode) {
        case "addfile": {
          if (!nzb?.length) return json({ status: false, error: "No file given" });
          const m = meta();
          m.name = m.name || nameOf(q.filename) || "download";
          return json(await engine.add(m, { nzb }));
        }
        case "addurl": {
          const m = meta();
          // With no nzbname the name is a guess from the URL; the indexer's own file name replaces it if it gives one.
          if (!m.name) m.nameGuessed = true;
          m.name = m.name || nameOf(String(q.name).split("/").pop()?.split("?")[0]) || "download";
          return json(await engine.add(m, { url: q.name }));
        }
        case "queue":
          return q.name ? await queueAction(q) : await queue(q);
        case "history":
          return q.name ? await historyAction(q) : await history(q);
        case "retry":
          return await retry(q, nzb);
        default: {
          // Only read-only calls the apps use are forwarded, with the real client's own key. Everything else is refused,
          // so the front door cannot reach the real SABnzbd's config, shutdown or other add modes.
          if (!PASS_MODES.has(q.mode)) return json({ status: false, error: "Not supported by Throttlearr" });
          const { apikey, ...params } = q;
          const r = await upstream.raw(params);
          return { status: r.status, type: r.type, body: r.body };
        }
      }
    } catch (err) {
      if (err.sabError) return json({ status: false, error: err.sabError }, 200);
      return json({ status: false, error: `Throttlearr could not reach the download client: ${err.message}` }, 200);
    }
  }
  handle.media = media;
  return handle;
}
