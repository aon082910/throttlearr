// Name check: does a held movie grab's release name match the movie the app grabbed it for?
// The app (Radarr) writes a "grabbed" history record under the id Throttlearr gave it, with the movie attached. The
// release name is parsed (title before the year) and compared with the movie's title and original title.
// Mismatches found by a review of real Radarr grabs: another film with the same year or a remake (year differs), a
// different film with a shared word, and releases named in another language.

const YEAR = /(?:^|[\s([-])((?:19|20)\d{2})(?=[\s)\]-]|$)/g;
// Words that start the technical part of a name when it has no year.
const TECH = /\s(?:2160p|1080p|1080i|720p|576p|480p|4k|uhd|bluray|blu ray|bdrip|brrip|webrip|web dl|web|hdtv|dvdrip|dvd|remux|x264|x265|h264|h265|hevc|german|french|multi|dual|dl|subbed|dubbed|proper|repack|extended|unrated|complete)(?:\s|$)/i;

// Edition and source words that can stand before the year ("How.To.Make.Money.Selling.Drugs.LIMITED.2012").
const TAG_WORDS = new Set(["limited", "docu", "doku", "unrated", "extended", "remastered", "uncut", "dc", "proper", "repack", "internal", "festival", "stv", "theatrical", "criterion", "uncensored"]);
// A language tag: the release carries a translated title after the original one ("Andre.Die.kleine.Robbe.1994.German.DL").
const LANG = /(?:^|[.\s_-])(?:german|deutsch|french|truefrench|vff|vof|ita|italian|spanish|castellano|dutch|flemish|nordic|swedish|danish|norwegian|finnish|polish|russian|hindi|dl|multi|dual)(?=[.\s_-]|$)/i;

/** The title words with edition tags at the end and a "Somebody Presents" start removed. */
function cleanTitle(t) {
  const words = String(t).replace(/^.*?\bpresents\s+/i, "").split(/\s+/);
  while (words.length > 1 && TAG_WORDS.has(words[words.length - 1].toLowerCase())) words.pop();
  return words.join(" ");
}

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
  const parts = p.title.split(/\s+aka\s+/i).map(cleanTitle);
  const same = (opts) => {
    const want = targetNames(target, opts);
    return parts.map((x) => normTitle(x, opts)).some((g) => g && want.has(g));
  };
  // A franchise name in front ("Peter Pan Return to Never Land" for "Return to Never Land") is the same film, when
  // the whole title (of 2 words or more) ends the name.
  const full = [target.title, target.originalTitle].filter((t) => t && String(t).trim().split(/\s+/).length >= 2).map((t) => normTitle(t, { dropNumbers: true }));
  const prefixed = parts.some((x) => { const g = normTitle(x, { dropNumbers: true }); return full.some((f) => f && g.length > f.length && g.endsWith(f)); });
  // A release with a language tag often puts the translated title after the original one ("Andre Die kleine Robbe"
  // for Andre): the name starting with the whole title is enough there.
  const lang = LANG.test(String(release));
  // A one-word title is a common start ("Mary" in "Mary Poppins Returns"): there the year must be exactly the same.
  const oneWordYear = (t) => String(t).trim().split(/\s+/).length > 1 || !p.year || !target.year || p.year === target.year;
  const translated = lang && parts.some((x) => { const g = normTitle(x); return [target.title, target.originalTitle].some((t) => { const f = t && normTitle(t); return f && f.length >= 4 && g.length > f.length && g.startsWith(f) && (oneWordYear(t)); }); });
  const titleOk = same() || same({ dropNumbers: true }) || prefixed || translated;
  const yearOk = !p.year || !target.year || Math.abs(p.year - target.year) <= 1;
  const label = `${target.title}${target.year ? ` (${target.year})` : ""}`;
  if (!yearOk) return { kind: "year", reason: `Name says ${p.year}, the app grabbed it for ${label}` };
  if (!titleOk) return { kind: "title", reason: `Name says "${p.title}", the app grabbed it for ${label}` };
  return null;
}

/** Language names from an app's language list ([{id, name}] or names); "Unknown" and "Any" say nothing. */
export function langNames(list) {
  return [...new Set((list ?? []).map((l) => (typeof l === "string" ? l : l?.name)).filter((n) => n && n !== "Unknown" && n !== "Any"))];
}

/**
 * Language check: the languages the app read from the release name must include English or the title's original
 * language (a French film in French is fine). Nothing read = nothing to judge. Returns null or {kind, reason}.
 */
export function langVerdict(languages, original) {
  const names = langNames(languages);
  if (!names.length || names.includes("English") || (original && names.includes(original))) return null;
  return { kind: "language", reason: `Language: the app reads ${names.join(" + ")}, no English${original && original !== "English" ? ` or ${original}` : ""}` };
}

/**
 * What a grab was for, from the app's "grabbed" history record: a movie (title check and language) or a series
 * (language only). langs are the languages the app read from this release name. null for anything else (music).
 */
export function targetFromRecord(rec) {
  const langs = langNames(rec?.languages);
  if (rec?.movie) {
    const m = rec.movie;
    return { title: m.title, originalTitle: m.originalTitle, year: m.year, lang: m.originalLanguage?.name ?? null, langs };
  }
  if (rec?.series || rec?.episode) return { tv: true, lang: rec.series?.originalLanguage?.name ?? null, langs };
  return null;
}

// "English" that is only the subtitles: the apps read "Spanish.English.Subs" as English audio.
const ENGLISH_WORD = /^(?:english|eng|en)$/i;
const SUB_WORD = /^(?:subs?|subbed|subtitles?|subtitled)$/i;
const words = (release) => String(release ?? "").split(/[.\s_()[\]-]+/).filter(Boolean);
/** A dual or multi language release (DL, DUAL, MULTi): the original audio is in it too. "WEB-DL" is not one. */
export function multiLang(release) {
  const w = words(release);
  return w.some((x, i) => /^(?:dual|multi)$/i.test(x) || (/^dl$/i.test(x) && !/^web$/i.test(w[i - 1] ?? "")));
}
function englishOnlySubs(release) {
  const w = words(release);
  if (multiLang(release)) return false; // dual or multi language: English audio is there
  const at = w.map((x, i) => (ENGLISH_WORD.test(x) ? i : -1)).filter((i) => i >= 0);
  return at.length > 0 && at.every((i) => SUB_WORD.test(w[i + 1] ?? ""));
}

/** Name check for movies, then the language check (when on). null = passes. */
export function judgeRelease(release, target, { language = true } = {}) {
  if (!target) return null;
  if (!target.tv) {
    const v = nameVerdict(release, target);
    if (v) return v;
  }
  if (!language) return null;
  let langs = englishOnlySubs(release) ? (target.langs ?? []).filter((n) => n !== "English") : target.langs;
  // "MULTi.VF2" or "German.DL": the apps read only the dub, but the original audio is there too (0.7.0).
  if (multiLang(release) && target.lang && langs?.length) langs = [...langs, target.lang];
  return langVerdict(langs, target.lang);
}
