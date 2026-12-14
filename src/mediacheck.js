// MEDIA_CHECK: looks inside a finished download before the app sees it as finished (docs/language-check-design.md).
// Release names do not say which audio is in the file, so ffprobe reads it. While the check runs, the app is told the
// job is still "Verifying"; then the job is Completed, or (MEDIA_CHECK=reject) Failed, and the app searches again.
//
// Rules: any audio order is fine if one track is English, or the title's original language, or has no language tag.
// Only a TV episode with no tagged audio at all is judged by its length. A check that cannot run never holds a job up
// for ever: the job passes and an event says why.

import { execFile } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { basename, extname, join, relative, resolve, isAbsolute } from "node:path";
import { appsFromConfig, findGrab, searchFor } from "./apps.js";

/** The longest a finished job is shown as Verifying before it passes unchecked. */
export const HOLD_MS = 10 * 60_000;
/** History entries older than this were imported (or given up on) long ago. */
const OLD_MS = 86_400_000;
/** After this many refusals for the same movie or episode in a day, it is only warned about (no refuse loop). */
export const REFUSALS_PER_DAY = 3;
const PARALLEL = 2;
const PROBE_TIMEOUT_MS = 60_000;
const APP_TIMEOUT_MS = 10_000;
const MAX_FILES = 100;
const MAX_DEPTH = 4;

const VIDEO = new Set([".mkv", ".mp4", ".m4v", ".avi", ".ts", ".m2ts", ".mov", ".wmv", ".mpg", ".mpeg"]);
const SAMPLE = /(^|[.\-_ ])sample([.\-_ ]|$)/i;
/** Tags that name no language. */
const UNLABELLED = new Set(["", "und", "unk", "unknown", "mis", "mul", "zxx"]);
const ENGLISH = new Set(["en", "eng", "en-us", "en-gb", "enm", "cpe", "english"]);
/** Names that differ between the apps and Intl for the same spoken language. */
const ALIASES = { cantonese: "chinese", mandarin: "chinese", flemish: "dutch", tagalog: "filipino" };

const languageNames = new Intl.DisplayNames(["en"], { type: "language" });
const simpleName = (name) => {
  const n = String(name ?? "").replace(/\(.*?\)/g, "").trim().toLowerCase();
  return ALIASES[n] ?? n;
};

/** The English name of a track's language tag, or null when the tag names no language we know. */
export function trackLanguage(tag) {
  const code = String(tag ?? "").trim().toLowerCase();
  if (UNLABELLED.has(code)) return null;
  if (ENGLISH.has(code)) return "English";
  try {
    const name = languageNames.of(code);
    return name && name.toLowerCase() !== code && !/unknown/i.test(name) ? name : null;
  } catch {
    return null;
  }
}

const sameLanguage = (a, b) => {
  const x = simpleName(a);
  const y = simpleName(b);
  return x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `) || x.endsWith(` ${y}`) || y.endsWith(` ${x}`);
};

/** ffprobe on one file: {seconds, audio: [language tag, ...]}. No shell, so a file name is never a command. */
export function ffprobeFile(file) {
  return new Promise((done, fail) => {
    execFile("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file], { timeout: PROBE_TIMEOUT_MS, maxBuffer: 10_000_000 }, (err, stdout, stderr) => {
      // err.message repeats the whole command; what ffprobe itself said is the useful part.
      const why = err?.killed ? "timed out" : String(stderr ?? "").trim().split("\n").pop() || err?.code;
      if (err) return fail(new Error(err.code === "ENOENT" ? "ffprobe is not installed" : `ffprobe failed: ${why}`));
      try {
        const body = JSON.parse(stdout);
        done({
          seconds: Number(body.format?.duration) || 0,
          audio: (body.streams ?? []).filter((s) => s.codec_type === "audio").map((s) => s.tags?.language ?? s.tags?.LANGUAGE ?? ""),
        });
      } catch (e) {
        fail(new Error(`ffprobe answer not readable: ${e.message}`));
      }
    });
  });
}

const inside = (root, path) => {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** SABnzbd's path for a finished job, as this container sees it. null when it is not under the downloads folder. */
export function localPath(storage, completeDir, downloadPath) {
  const from = String(storage ?? "");
  const base = String(completeDir ?? "").replace(/[\\/]+$/, "");
  let path = null;
  if (base && (from.startsWith(`${base}/`) || from.startsWith(`${base}\\`))) path = join(downloadPath, ...from.slice(base.length + 1).split(/[\\/]+/));
  else if (from && inside(downloadPath, from)) path = resolve(from);
  // The job's own folder or file, never the whole downloads folder.
  return path && inside(downloadPath, path) && resolve(path) !== resolve(downloadPath) ? path : null;
}

/** The video files of a finished job, largest first, samples left out. Links are not followed. Throws if not there. */
export function findVideos(path) {
  const found = [];
  const add = (file) => {
    if (VIDEO.has(extname(file).toLowerCase()) && !SAMPLE.test(basename(file, extname(file)))) found.push({ file, size: statSync(file).size });
  };
  const walk = (dir, depth) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isFile()) add(join(dir, e.name));
      else if (e.isDirectory() && depth < MAX_DEPTH && !SAMPLE.test(e.name)) walk(join(dir, e.name), depth + 1);
    }
  };
  if (statSync(path).isDirectory()) walk(path, 0);
  else add(path);
  return found.sort((a, b) => b.size - a.size).map((f) => f.file);
}

/**
 * Judge probed files. target: {original, tv, pack, minutes}. files: [{name, seconds, audio}].
 * Returns null (fine) or {reason, refuse}: refuse false means the finding is only ever a warning.
 */
export function judgeMedia(files, { original, tv, pack, minutes }) {
  for (const f of files) {
    if (!f.audio.length) continue;
    const names = f.audio.map(trackLanguage);
    if (names.some((n) => n === null || n === "English" || sameLanguage(n, original))) continue;
    const wanted = original && original !== "English" ? `English or ${original}` : "English";
    return { refuse: true, reason: `audio is ${[...new Set(names)].join(" + ")} only, needs ${wanted}${pack ? ` (${f.name})` : ""}` };
  }
  // Length: only one file, and only when no track says what it is (a tagged track already answered the question).
  if (pack || !minutes || !files.length) return null;
  const f = files[0];
  if (!f.seconds || f.audio.some((tag) => trackLanguage(tag) !== null)) return null;
  const real = f.seconds / 60;
  const text = `runs ${Math.round(real)} minutes, listed ${Math.round(minutes)}, audio not labelled`;
  if (tv) return real > minutes * 2.2 && real - minutes > 20 ? { refuse: true, reason: text } : null;
  return real < minutes * 0.6 || real > minutes * 1.5 ? { refuse: false, reason: text } : null;
}

export class MediaCheck {
  constructor({ engine, store, upstream, cfg }) {
    Object.assign(this, { engine, store, upstream, cfg });
    this.pending = new Map(); // job id -> promise
    this.waiting = [];
    this.running = 0;
    this.completeDir = null;
  }

  get enabled() {
    return this.cfg.mediaCheck !== "off" && this.cfg.upstreamType === "sabnzbd" && appsFromConfig(this.cfg).length > 0;
  }

  /** One history slot of the real client, as the app should see it. Never waits: the probe runs on its own. */
  review(slot) {
    if (!this.enabled || slot.status !== "Completed") return slot;
    const job = this.store.byUpstream(slot.nzo_id);
    if (!job) return slot; // not a job that came through Throttlearr
    if (job.media_check) return this.#answer(slot, job.media_check);
    const now = Date.now();
    if (slot.completed && now - slot.completed * 1000 > OLD_MS) return slot;
    if (!job.media_seen) this.store.update(job.id, { media_seen: now });
    else if (now - job.media_seen >= HOLD_MS) {
      this.#record(job, "skip", `not checked within ${HOLD_MS / 60_000} minutes, passed`);
      return this.#answer(slot, this.store.get(job.id).media_check);
    }
    this.#queue(job, slot);
    return { ...slot, status: "Verifying" };
  }

  #answer(slot, check) {
    if (!check.startsWith("refused: ")) return slot;
    return { ...slot, status: "Failed", fail_message: `Media check: ${check.slice("refused: ".length)}` };
  }

  /** Resolves when no probe is running or waiting (for tests and shutdown). */
  async idle() {
    while (this.pending.size) await Promise.all(this.pending.values());
  }

  #queue(job, slot) {
    if (this.pending.has(job.id)) return;
    const run = new Promise((done) => this.waiting.push(done))
      .then(() => this.#check(job, slot))
      .catch((err) => this.#record(job, "skip", err.message))
      .catch((err) => this.engine.log("media-check", job.id, err.message))
      .finally(() => {
        this.running -= 1;
        this.pending.delete(job.id);
        this.#next();
      });
    this.pending.set(job.id, run);
    this.#next();
  }

  #next() {
    while (this.running < PARALLEL && this.waiting.length) {
      this.running += 1;
      this.waiting.shift()();
    }
  }

  /** The verdict is written once: a late probe must not change a job the app has already seen as Completed. */
  #record(job, verdict, reason, key = null) {
    const check = reason ? `${verdict}: ${reason}` : verdict;
    if (!this.store.setMediaCheck(job.id, check, key)) return;
    const kind = { ok: "media-ok", warn: "media-warn", refused: "media-refused", skip: "media-skipped" }[verdict];
    const msg = `${job.name}: ${reason ?? "audio is fine"}`;
    this.store.event(job.id, kind, msg);
    const counter = { warn: "mediaWarned", refused: "mediaRefused", skip: "mediaSkipped" }[verdict];
    if (counter) this.engine.counters[counter] += 1;
    if (verdict === "warn" || verdict === "refused") this.engine.notify.push("media-check", `${verdict === "warn" ? "Would refuse" : "Refused"}: ${msg}`);
    if (verdict !== "ok") this.engine.log(kind, msg);
  }

  async #completeDir() {
    this.completeDir ??= (await this.upstream.call({ mode: "get_config" }))?.config?.misc?.complete_dir ?? null;
    return this.completeDir;
  }

  async #check(job, slot) {
    if (this.store.get(job.id)?.media_check) return; // timed out while waiting its turn
    const grab = await findGrab(appsFromConfig(this.cfg), job.id, { fetchFn: this.engine.fetchFn, log: this.engine.log, timeoutMs: APP_TIMEOUT_MS });
    if (!grab) return this.#record(job, "skip", "no app has a grab record for this download");
    const rec = grab.records[0];
    const media = rec.movie ?? rec.series;
    const original = media?.originalLanguage?.name;
    if (!original || original === "Unknown") return this.#record(job, "skip", "the app gives no original language");

    const path = localPath(slot.storage, await this.#completeDir(), this.cfg.downloadPath);
    if (!path) return this.#record(job, "skip", `"${slot.storage}" is not under the client's download folder`);
    let videos;
    try {
      videos = findVideos(path);
    } catch (err) {
      return this.#record(job, "skip", `cannot read ${path} (${err.code ?? err.message}): already moved, or the downloads folder is not mapped`);
    }
    if (!videos.length) return this.#record(job, "skip", "no video file in the download");

    const tv = !rec.movie;
    const what = searchFor(grab.records);
    const pack = tv && (grab.records.length > 1 || what?.key.startsWith("season:"));
    const probe = this.engine.probeFile ?? ffprobeFile;
    const files = [];
    let failed = null;
    for (const file of videos.slice(0, pack ? MAX_FILES : 1)) {
      try {
        files.push({ name: basename(file), ...(await probe(file)) });
      } catch (err) {
        failed = err.message;
      }
    }
    if (!files.some((f) => f.audio.length)) return this.#record(job, "skip", failed ?? "no audio track found");

    const minutes = tv ? rec.episode?.runtime || rec.series?.runtime : rec.movie.runtime;
    const bad = judgeMedia(files, { original, tv, pack, minutes });
    const key = what ? `${grab.app.name}:${what.key}` : null;
    if (!bad) return this.#record(job, "ok", null, key);
    if (this.cfg.mediaCheck !== "reject" || !bad.refuse) return this.#record(job, "warn", bad.reason, key);
    if (key && this.store.mediaRefusedSince(key, Date.now() - 86_400_000) >= REFUSALS_PER_DAY) {
      return this.#record(job, "warn", `${bad.reason} (not refused: already ${REFUSALS_PER_DAY} refusals today for this title)`, key);
    }
    return this.#record(job, "refused", bad.reason, key);
  }
}
