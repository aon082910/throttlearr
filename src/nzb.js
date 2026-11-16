// Looks inside an NZB before the download client gets it. An NZB is an XML list of the posts that make a release, so
// file names, sizes and an optional password note are all there is to judge by. The checks catch what a release name
// cannot show: a post that holds only an .nfo, a sample clip, or a program.
// Lifted from AoNarr's built-in Throttlearr (services/throttlearr/nzbInspect.ts), so both behave the same.

const ENTITIES = { "&quot;": '"', "&amp;": "&", "&lt;": "<", "&gt;": ">", "&apos;": "'", "&#39;": "'" };
const decode = (s) => s.replace(/&(?:quot|amp|lt|gt|apos|#39);/g, (m) => ENTITIES[m] ?? m);
const MAX_TAG_CHARS = 4096; // a real <file> or <segment> tag is a few hundred characters
export const SAMPLE_MAX_BYTES = 70 * 1_000_000;

/** `"Name.mkv" yEnc (1/50)` -> Name.mkv */
export function fileNameFromSubject(subject) {
  const quoted = /"([^"]+)"/.exec(subject);
  if (quoted) return quoted[1].trim();
  const before = subject.replace(/\s+yEnc\b.*$/i, "").replace(/^\s*\[\d+\/\d+\]\s*-?\s*/, "").trim();
  return before || subject.trim();
}

// A plain indexOf scan instead of one big regex: a hostile file with thousands of unclosed tags then costs one pass.
function nextTag(xml, name, from) {
  const needle = `<${name}`;
  for (let at = xml.indexOf(needle, from); at >= 0; at = xml.indexOf(needle, at + needle.length)) {
    const c = xml.charCodeAt(at + needle.length);
    if (c === 32 || c === 62 || c === 47 || c === 9 || c === 10 || c === 13) return at;
  }
  return -1;
}

/** @returns {{files: {name: string, bytes: number}[], password: string|null}} */
export function parseNzb(xml) {
  const files = [];
  let pos = 0;
  for (;;) {
    const open = nextTag(xml, "file", pos);
    if (open < 0) break;
    const tagEnd = xml.indexOf(">", open);
    if (tagEnd < 0) break;
    const close = xml.indexOf("</file>", tagEnd);
    if (close < 0) break;
    pos = close + 7;
    if (tagEnd - open > MAX_TAG_CHARS) continue;
    const subject = /\bsubject="([^"]*)"/.exec(xml.slice(open, tagEnd))?.[1] ?? "";
    let bytes = 0;
    for (let seg = nextTag(xml, "segment", tagEnd); seg >= 0 && seg < close; seg = nextTag(xml, "segment", seg + 8)) {
      const end = xml.indexOf(">", seg);
      if (end < 0 || end > close) break;
      if (end - seg > MAX_TAG_CHARS) continue;
      const n = /\bbytes="(\d+)"/.exec(xml.slice(seg, end));
      if (n) bytes += Number(n[1]);
    }
    files.push({ name: fileNameFromSubject(decode(subject)), bytes });
  }
  let password = null;
  const meta = xml.indexOf('type="password"');
  if (meta >= 0) {
    const from = xml.indexOf(">", meta);
    const to = from >= 0 ? xml.indexOf("<", from) : -1;
    if (from >= 0 && to > from && to - from <= MAX_TAG_CHARS) password = decode(xml.slice(from + 1, to).trim()) || null;
  }
  return { files, password };
}

const EXECUTABLE = /\.(?:exe|scr|bat|cmd|com|msi|lnk|vbs|ps1|jar|apk|dmg|pif)$/i;
const COMPANION = /\.(?:par2|nfo|sfv|srr|srs|txt|jpe?g|png|gif|nzb|url|diz|db|idx|sub|srt|ass|md5|sha1|log|cue|m3u|xml)$/i;
const SAMPLE_NAME = /(?:^|[^a-z0-9])sample(?:[^a-z0-9]|$)/i;
const PAYLOAD = /\.(?:mkv|mp4|m4v|avi|mov|wmv|ts|m2ts|mpe?g|webm|flv|iso|rar|7z|zip|r\d{2,3}|z\d{2}|\d{3}|part\d+\.rar)$/i;

// A sample is a file with the word in its name AND under the sample size (a film called "Sample Size" is whole).
// A name with no extension we know (an obfuscated post) is "unknown": it may well be the video, so never held against it.
function kindOf(f) {
  if (EXECUTABLE.test(f.name)) return "executable";
  if (COMPANION.test(f.name)) return "companion";
  if (SAMPLE_NAME.test(f.name) && f.bytes < SAMPLE_MAX_BYTES) return "sample";
  if (PAYLOAD.test(f.name)) return "payload";
  return "unknown";
}

const size = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);

/** Total size of everything that is, or may be, the release itself. */
export function payloadBytes(info) {
  return info.files.filter((f) => ["payload", "unknown"].includes(kindOf(f))).reduce((sum, f) => sum + f.bytes, 0);
}

/** null = fine; otherwise {code, reason}. A missing par2 is NOT refused (a clean post needs no repair). */
export function nzbVerdict(info, { minPayloadBytes = 0, rejectPassworded = false } = {}) {
  const exe = info.files.find((f) => kindOf(f) === "executable");
  if (exe) return { code: "executable", reason: `The NZB contains a program (${exe.name})` };
  if (info.files.length === 0) return { code: "empty", reason: "The NZB lists no files" };
  if (info.files.every((f) => !["payload", "unknown"].includes(kindOf(f))))
    return { code: "no-payload", reason: "The NZB holds no video or archive, only repair data, text or a sample" };
  const total = payloadBytes(info);
  if (minPayloadBytes > 0 && total < minPayloadBytes)
    return { code: "too-small", reason: `The NZB holds ${size(total)} of video, under the ${size(minPayloadBytes)} this setup needs` };
  if (rejectPassworded && info.password) return { code: "password", reason: "The NZB says it is password protected" };
  return null;
}
