// Requests first (SEERR_URL): a held job for a movie or series someone asked for in Seerr (Overseerr, Jellyseerr)
// goes ahead of the rest. The approved requests that are not available yet are read from Seerr's API every
// 10 minutes; a job carries the TMDB/TVDB ids of what it was grabbed for (from the app's grab record).

const TTL_MS = 10 * 60_000;
const PAGE = 100;
const MAX_PAGES = 20;
const TIMEOUT_MS = 15_000;

/** The keys a request matches: "movie:tmdb:1", "tv:tmdb:2", "tv:tvdb:3". */
export function requestKeys(media) {
  if (!media) return [];
  const out = [];
  if (media.mediaType === "movie") {
    if (media.tmdbId) out.push(`movie:tmdb:${media.tmdbId}`);
  } else if (media.mediaType === "tv") {
    if (media.tmdbId) out.push(`tv:tmdb:${media.tmdbId}`);
    if (media.tvdbId) out.push(`tv:tvdb:${media.tvdbId}`);
  }
  return out;
}

/** The keys a grab record matches (Radarr: movie.tmdbId; Sonarr: series.tvdbId and series.tmdbId), space separated. */
export function grabKeys(rec) {
  const out = [];
  if (rec?.movie?.tmdbId) out.push(`movie:tmdb:${rec.movie.tmdbId}`);
  if (rec?.series?.tmdbId) out.push(`tv:tmdb:${rec.series.tmdbId}`);
  if (rec?.series?.tvdbId) out.push(`tv:tvdb:${rec.series.tvdbId}`);
  return out.length ? out.join(" ") : null;
}

export class Seerr {
  constructor({ url, key, fetchFn = fetch, now = () => Date.now(), log = () => {} }) {
    Object.assign(this, { url: url.replace(/\/+$/, ""), key, fetchFn, now, log });
    this.set = new Set();
    this.at = 0;
    this.count = 0;
    this.error = null;
    this.loading = null;
  }

  /** Read the requests again when the last read is older than 10 minutes. Never throws. */
  refresh() {
    if (this.loading || this.now() - this.at < TTL_MS) return this.loading ?? Promise.resolve();
    this.loading = this.#load()
      .catch((err) => {
        this.error = err.message;
        this.at = this.now(); // try again in 10 minutes, keeping the last good list
        this.log("seerr", err.message);
      })
      .finally(() => (this.loading = null));
    return this.loading;
  }

  async #load() {
    const keys = new Set();
    let count = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await this.fetchFn(`${this.url}/api/v1/request?take=${PAGE}&skip=${page * PAGE}&filter=processing&sort=added`, {
        headers: { "X-Api-Key": this.key },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`Seerr answered ${res.status}`);
      const body = await res.json();
      const results = body?.results ?? [];
      for (const r of results) {
        count++;
        for (const k of requestKeys(r.media)) keys.add(k);
      }
      if (results.length < PAGE) break;
    }
    this.set = keys;
    this.count = count;
    this.error = null;
    this.at = this.now();
  }

  /** Was this job (its media_keys) requested? Uses the last list read. */
  has(mediaKeys) {
    return Boolean(mediaKeys) && String(mediaKeys).split(" ").some((k) => this.set.has(k));
  }

  status() {
    return { requests: this.count, at: this.at || null, error: this.error };
  }
}
