// Torrents: the info-hash the apps use as the download id, and the name and file list, from a magnet link or a
// .torrent file. A .torrent file is bencoded; its info-hash is the SHA-1 of the bytes of its "info" dictionary.
import { createHash } from "node:crypto";

const MAX_DEPTH = 64;

/**
 * Decodes bencode. Returns {value, infoRange}: infoRange is [start, end) of the top-level "info" value's bytes.
 * Strings stay Buffers. Throws on anything malformed.
 */
export function bdecode(buf) {
  let i = 0;
  let infoRange = null;
  const fail = (why) => { throw new Error(`bad torrent file: ${why} at byte ${i}`); };
  const int = (end) => {
    const s = buf.toString("latin1", i, end);
    if (!/^-?\d+$/.test(s)) fail("bad number");
    i = end + 1;
    return Number(s);
  };
  const read = (depth) => {
    if (depth > MAX_DEPTH) fail("nested too deep");
    if (i >= buf.length) fail("unexpected end");
    const c = buf[i];
    if (c === 0x69) { // i<n>e
      i++;
      const end = buf.indexOf(0x65, i);
      if (end < 0) fail("unclosed number");
      return int(end);
    }
    if (c === 0x6c) { // l...e
      i++;
      const out = [];
      while (buf[i] !== 0x65) { if (i >= buf.length) fail("unclosed list"); out.push(read(depth + 1)); }
      i++;
      return out;
    }
    if (c === 0x64) { // d...e
      i++;
      const out = {};
      while (buf[i] !== 0x65) {
        if (i >= buf.length) fail("unclosed dictionary");
        const key = read(depth + 1);
        if (!Buffer.isBuffer(key)) fail("dictionary key is not a string");
        const k = key.toString("latin1");
        const start = i;
        out[k] = read(depth + 1);
        if (depth === 0 && k === "info") infoRange = [start, i];
      }
      i++;
      return out;
    }
    if (c >= 0x30 && c <= 0x39) { // <len>:<bytes>
      const colon = buf.indexOf(0x3a, i);
      if (colon < 0) fail("bad string");
      const len = int(colon);
      if (len < 0 || i + len > buf.length) fail("string past the end");
      const s = buf.subarray(i, i + len);
      i += len;
      return s;
    }
    fail("unknown type");
  };
  const value = read(0);
  return { value, infoRange };
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32ToHex(s) {
  let bits = "";
  for (const ch of s.toUpperCase()) {
    const v = B32.indexOf(ch);
    if (v < 0) return null;
    bits += v.toString(2).padStart(5, "0");
  }
  return (bits.match(/.{4}/g) ?? []).map((b) => parseInt(b, 2).toString(16)).join("").slice(0, 40);
}

/** {hash, name} from a magnet link, or null. hash is 40 lower-case hex. */
export function magnetInfo(link) {
  const s = String(link ?? "").trim();
  if (!/^magnet:\?/i.test(s)) return null;
  const q = new URLSearchParams(s.slice(s.indexOf("?") + 1));
  for (const xt of q.getAll("xt")) {
    const m = /^urn:btih:([0-9a-f]{40}|[a-z2-7]{32})$/i.exec(xt);
    if (!m) continue;
    const hash = m[1].length === 40 ? m[1].toLowerCase() : base32ToHex(m[1]);
    if (hash) return { hash, name: q.get("dn") || null };
  }
  return null;
}

const str = (b) => (Buffer.isBuffer(b) ? b.toString("utf8") : null);

/** {hash, name, files: [{name, bytes}], bytes} from a .torrent file. Throws when it is not one. */
export function torrentInfo(buf) {
  const { value, infoRange } = bdecode(buf);
  const info = value?.info;
  if (!infoRange || !info || typeof info !== "object") throw new Error("bad torrent file: no info dictionary");
  const hash = createHash("sha1").update(buf.subarray(infoRange[0], infoRange[1])).digest("hex");
  const name = str(info["name.utf-8"]) ?? str(info.name) ?? null;
  const files = Array.isArray(info.files)
    ? info.files.map((f) => ({ name: (f["path.utf-8"] ?? f.path ?? []).map(str).join("/"), bytes: Number(f.length) || 0 }))
    : [{ name: name ?? "", bytes: Number(info.length) || 0 }];
  return { hash, name, files, bytes: files.reduce((t, f) => t + f.bytes, 0) };
}
