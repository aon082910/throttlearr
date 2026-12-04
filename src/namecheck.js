// Name check: does a held movie grab's release name match the movie the app grabbed it for?
// The app (Radarr) writes a "grabbed" history record under the id Throttlearr gave it, with the movie attached. The
// release name is parsed (title before the year) and compared with the movie's title and original title.
// Mismatches found by a review of real Radarr grabs: another film with the same year or a remake (year differs), a
// different film with a shared word, and releases named in another language.

const YEAR = /(?:^|[\s([-])((?:19|20)\d{2})(?=[\s)\]-]|$)/g;
// Words that start the technical part of a name when it has no year.
const TECH = /\s(?:2160p|1080p|1080i|720p|576p|480p|4k|uhd|bluray|blu ray|bdrip|brrip|webrip|web dl|web|hdtv|dvdrip|dvd|remux|x264|x265|h264|h265|hevc|german|french|multi|dual|dl|subbed|dubbed|proper|repack|extended|unrated|complete)(?:\s|$)/i;

const SPELLING = { judgement: "judgment", colour: "color", theatre: "theater" };
const ROMAN = { ii: "2", iii: "3", iv: "4", v: "5", vi: "6", vii: "7", viii: "8", ix: "9", x: "10" };

/**
 * A title reduced for comparing: lowercase, no accents, "%" as "percent", Roman numbers as digits, no leading
 * "the"/"a"/"an", no "and"/"&", then all spaces and punctuation removed ("1-Ichi" = "1Ichi", "After.Life" = "Afterlife").
 */
export function normTitle(s, { dropNumbers = false } = {}) {
  let words = String(s ?? "")
    .replace(/[\u00c6\u00e6]/g, "ae")
    .replace(/[\u0152\u0153]/g, "oe")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/%/g, " percent ")
    .replace(/(\d)[,.](?=\d{3}\b)/g, "$1")
    .replace(/['\u2019`\u00b4]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => ROMAN[w] ?? w)
    .map((w) => SPELLING[w] ?? w)
    .filter((w) => w !== "and");
  // Sequel numbers and "part": "Death Race 3 Inferno" = "Death Race: Inferno", "Henry II ..." = "Henry: ..., Part 2".
  if (dropNumbers) words = words.filter((w) => w !== "part" && !/^\d{1,2}$/.test(w));
  if (words.length > 1 && ["the", "a", "an"].includes(words[0])) words.shift();
  return words.join("");
}

/** The names a target may go by: its title, original title, and each side of a "Main: Subtitle" title. */
function targetNames(target, opts) {
  const out = new Set();
  for (const t of [target.title, target.originalTitle]) {
    if (!t) continue;
    out.add(normTitle(t, opts));
    const [main, ...rest] = String(t).split(/:\s+/);
    if (rest.length) {
      out.add(normTitle(main, opts));
      out.add(normTitle(rest.join(" "), opts));
    }
  }
  out.delete("");
  return out;
}

/** Title and year from a movie release name. Year is null when the name has none. */
export function parseMovieName(release) {
  const s = String(release ?? "")
    .replace(/\.(mkv|mp4|avi|nzb)$/i, "")
    .replace(/^\[[^\]]*\]\s*/, "")
    .replace(/[._]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // The year is the first one after the start (a title can itself be a year: "1992 2022 Bluray").
  for (const m of s.matchAll(YEAR)) {
    const at = m.index + m[0].indexOf(m[1]);
    if (at === 0) continue;
    const title = s.slice(0, at).replace(/[\s([-]+$/, "").trim();
    if (title) return { title, year: Number(m[1]) };
  }
  const tech = (" " + s).search(TECH);
  return { title: (tech > 0 ? s.slice(0, tech - 1) : s).replace(/-[^\s-]*$/, "").trim(), year: null };
}

/**
 * Compare a release with its target. target: {title, originalTitle?, year?}.
 * Returns null when it matches (or cannot be judged), else {kind: "year" | "title", reason}.
 */
export function nameVerdict(release, target) {
  if (!target?.title) return null;
  const p = parseMovieName(release);
  if (!p.title) return null;
  // "Title AKA Other Title": either name may be the one the app knows. Compared as they are, then without numbers.
  const parts = p.title.split(/\s+aka\s+/i);
  const same = (opts) => {
    const want = targetNames(target, opts);
    return parts.map((x) => normTitle(x, opts)).some((g) => g && want.has(g));
  };
  // A franchise name in front ("Peter Pan Return to Never Land" for "Return to Never Land") is the same film, when
  // the whole title (of 2 words or more) ends the name.
  const full = [target.title, target.originalTitle].filter((t) => t && String(t).trim().split(/\s+/).length >= 2).map((t) => normTitle(t, { dropNumbers: true }));
  const prefixed = parts.some((x) => { const g = normTitle(x, { dropNumbers: true }); return full.some((f) => f && g.length > f.length && g.endsWith(f)); });
  const titleOk = same() || same({ dropNumbers: true }) || prefixed;
  const yearOk = !p.year || !target.year || Math.abs(p.year - target.year) <= 1;
  const label = `${target.title}${target.year ? ` (${target.year})` : ""}`;
  if (!yearOk) return { kind: "year", reason: `Name says ${p.year}, the app grabbed it for ${label}` };
  if (!titleOk) return { kind: "title", reason: `Name says "${p.title}", the app grabbed it for ${label}` };
  return null;
}
