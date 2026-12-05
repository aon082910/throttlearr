// The *arr apps behind Throttlearr (Radarr, Sonarr, Lidarr, Whisparr), read and driven through their own APIs.
// Used to find what a job was grabbed for (history by download id), and to replace a refused grab: ask the app for
// its search results for the same movie, episode, season or album, pick the first release the app itself accepts
// that Throttlearr would not refuse, and tell the app to grab it. The app then tracks and imports it as its own grab.

const TIMEOUT_MS = 10_000;
const SEARCH_TIMEOUT_MS = 180_000; // the app searches every indexer: 20-60 s is normal
// The app deletes each item in the download client before it answers: with a busy SABnzbd that takes seconds each.
const REMOVE_TIMEOUT_MS = 600_000;

/** Configured apps, from RADARR_URL / RADARR_API_KEY and the like. Lidarr's API is v1, the others v3. */
export function appsFromConfig(cfg) {
  return Object.entries(cfg.apps ?? {})
    .filter(([, a]) => a.url && a.key)
    .map(([name, a]) => ({ name, url: a.url, key: a.key, api: `${a.url}/api/${name === "lidarr" ? "v1" : "v3"}` }));
}

async function call(app, path, { fetchFn, method = "GET", body, timeoutMs = TIMEOUT_MS } = {}) {
  const res = await fetchFn(`${app.api}${path}`, {
    method,
    headers: { "X-Api-Key": app.key, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${app.name} answered ${res.status}`);
  if (res.status === 204 || method === "DELETE") return null; // a DELETE answers with an empty body
  return res.json();
}

/**
 * The app that grabbed this download id, with its "grabbed" history records (one per episode for a season pack).
 * Returns {app, records} or null when no app knows it (yet). An app that cannot be reached is skipped.
 */
export async function findGrab(apps, downloadId, { fetchFn = fetch, log = () => {}, timeoutMs = TIMEOUT_MS } = {}) {
  for (const app of apps) {
    try {
      const inc = app.name === "radarr" ? "&includeMovie=true" : app.name === "lidarr" ? "" : "&includeSeries=true&includeEpisode=true";
      const body = await call(app, `/history?downloadId=${encodeURIComponent(downloadId)}&pageSize=100${inc}`, { fetchFn, timeoutMs });
      // Only records for this id: an app that ignored the filter would otherwise hand back someone else's grab.
      const id = String(downloadId).toLowerCase();
      const records = (body?.records ?? body ?? []).filter((r) => r.eventType === "grabbed" && String(r.downloadId ?? "").toLowerCase() === id);
      if (records.length) return { app, records };
    } catch (err) {
      log("app-lookup", app.name, err.message);
    }
  }
  return null;
}

/** What to search for, from the grab records: a movie, an album, a season (season pack) or one episode. */
export function searchFor(records) {
  const r = records[0];
  if (r.movieId) return { query: `movieId=${r.movieId}`, key: `movie:${r.movieId}` };
  if (r.albumId) return { query: `albumId=${r.albumId}`, key: `album:${r.albumId}` };
  if (r.episodeId) {
    const season = r.episode?.seasonNumber;
    // Sonarr 4 says what the release was; without that (Whisparr) several episodes in one grab count as a pack.
    const type = r.data?.releaseType;
    const pack = type ? type === "SeasonPack" : records.length > 1;
    if (pack && r.seriesId && season !== undefined) return { query: `seriesId=${r.seriesId}&seasonNumber=${season}`, key: `season:${r.seriesId}:${season}` };
    return { query: `episodeId=${r.episodeId}`, key: `episode:${r.episodeId}` };
  }
  return null;
}

/** The app's own search results (it queries every indexer). */
export function searchReleases(app, query, { fetchFn = fetch } = {}) {
  return call(app, `/release?${query}`, { fetchFn, timeoutMs: SEARCH_TIMEOUT_MS });
}

// The refused job still sits in the app's queue, so the app marks the other releases "in queue". Those are not real
// objections: the refused job is about to be reported failed.
const QUEUE_ONLY = /queue/i;

/**
 * The first release the app accepts (apart from "already in queue") that is usenet, not one of the refused names, and
 * passes `check(release)` (returns true to accept). In the app's own order of preference.
 */
export function pickRelease(releases, { refused = new Set(), check = () => true } = {}) {
  const lower = new Set([...refused].map((n) => String(n).toLowerCase()));
  // The app's preference order (releaseWeight: 0 = its first choice), so the pick is the one the app would take.
  const ordered = [...(releases ?? [])].sort((a, b) => (a.releaseWeight ?? 0) - (b.releaseWeight ?? 0));
  return (
    ordered.find((r) => {
      if (r.protocol !== "usenet" || r.downloadAllowed === false || r.temporarilyRejected) return false;
      if (r.rejected && !(r.rejections ?? []).every((x) => QUEUE_ONLY.test(x))) return false;
      if (lower.has(String(r.title).toLowerCase())) return false;
      return check(r);
    }) ?? null
  );
}

/**
 * The app's torrent queue: download id (lower case) -> queue item ids (one per episode for a season pack). Only
 * torrents: the live usenet queues hold thousands of items (Radarr 4833, Sonarr 7432), far past one page.
 */
export async function torrentQueue(app, { fetchFn = fetch } = {}) {
  const body = await call(app, "/queue?page=1&pageSize=1000&protocol=torrent", { fetchFn });
  const out = new Map();
  for (const r of body?.records ?? body ?? []) {
    const id = String(r.downloadId ?? "").toLowerCase();
    if (id) out.set(id, [...(out.get(id) ?? []), r.id]);
  }
  return out;
}

/**
 * Remove queue items as failed: the app blocklists the release, has its download client delete it, and (with its
 * "redownload failed" setting) searches again. The way to refuse a torrent: qBittorrent has no failed state.
 */
export function removeFromQueue(app, ids, { fetchFn = fetch, blocklist = true, skipRedownload = false, removeFromClient = true, timeoutMs = REMOVE_TIMEOUT_MS } = {}) {
  return call(app, `/queue/bulk?removeFromClient=${removeFromClient}&blocklist=${blocklist}&skipRedownload=${skipRedownload}`, { fetchFn, method: "DELETE", body: { ids }, timeoutMs });
}

const INCLUDE = { radarr: "&includeMovie=true", lidarr: "&includeArtist=true&includeAlbum=true" };

/** The app's whole queue for one protocol, every page, with what each item was grabbed for. */
export async function appQueue(app, { protocol = "usenet", fetchFn = fetch, pageSize = 1000 } = {}) {
  const out = [];
  for (let page = 1; page < 100; page++) {
    const inc = INCLUDE[app.name] ?? "&includeSeries=true&includeEpisode=true";
    const body = await call(app, `/queue?page=${page}&pageSize=${pageSize}&protocol=${protocol}${inc}`, { fetchFn, timeoutMs: 60_000 });
    const recs = body?.records ?? body ?? [];
    out.push(...recs);
    if (recs.length < pageSize || out.length >= (body?.totalRecords ?? 0)) break;
  }
  return out;
}

/** Tell the app to grab a release from its last search; it sends it to its download client (Throttlearr). */
export function grabRelease(app, release, { fetchFn = fetch } = {}) {
  return call(app, "/release", { fetchFn, method: "POST", body: { guid: release.guid, indexerId: release.indexerId }, timeoutMs: 60_000 });
}
