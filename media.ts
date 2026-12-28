// Media in the autonomy trail (docs/media.md): screenshots, images, short clips and PDFs that agents attach to what
// they report, so the owner sees the evidence where he reviews.
//   store    content-addressed files under the board home (<db folder>/media/<sha256>.<ext>), never in a repo.
//            Allowlisted types by their bytes, not their name (png, jpg, webp, gif, mp4, pdf); size caps per class
//            (settings media.max_image_mb, media.max_video_mb, media.max_pdf_mb); images lose EXIF, XMP, text
//            chunks and comments before they are hashed, so the stored bytes are the hashed bytes.
//   ledger   every attach, removal and cleanup is one row of an append-only, hash-chained journal (media_ledger)
//            carrying the file's sha256: a swapped file or an edited row shows on `chaos media verify`. A decision
//            row with attachments also carries their hashes in its own chain (decisions.ts, `media`).
//   links    many-to-many: one file can be linked to items, reports, decisions, runs, goals and approvals.
//   rm       the owner only; the file goes and a tombstone row stays in the ledger.
//   clean    an agent asks (`chaos media clean request --older-than N`); the owner applies, as with storage.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import type { Command } from "./api";
import { CONFIG } from "./config";
import { DEFAULTS } from "./defaults";
import { nowS } from "./clock";
import { getSetting } from "./settings";
import { BoardError, logEvent, type Ctx } from "./store";
import { redact } from "./prompt";
import { ensureRequests } from "./resource-requests";

// ---- types and caps ----

export const TYPES = {
  "image/png": { ext: "png", cls: "image" },
  "image/jpeg": { ext: "jpg", cls: "image" },
  "image/webp": { ext: "webp", cls: "image" },
  "image/gif": { ext: "gif", cls: "image" },
  "video/mp4": { ext: "mp4", cls: "video" },
  "application/pdf": { ext: "pdf", cls: "pdf" },
} as const;
export type Mime = keyof typeof TYPES;
type Cls = (typeof TYPES)[Mime]["cls"];
const CAP_SETTING: Record<Cls, string> = { image: "media.max_image_mb", video: "media.max_video_mb", pdf: "media.max_pdf_mb" };
const MB = 1024 * 1024;
export const capBytes = (db: Database, cls: Cls) => Number(getSetting(db, CAP_SETTING[cls])) * MB;

/** What can carry an attachment. */
export const TARGETS = ["item", "report", "decision", "run", "goal", "approval"] as const;
export type Target = (typeof TARGETS)[number];

const MP4_BRANDS = new Set(["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "dash", "mmp4", "MSNV"]);

/** The type by the file's first bytes (never its name); null when it isn't one the board keeps. */
export function sniff(b: Uint8Array): Mime | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 8 && b[0] === 0x89 && ascii(1, 4) === "PNG" && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) return "image/gif";
  if (b.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (b.length >= 12 && ascii(4, 8) === "ftyp" && MP4_BRANDS.has(ascii(8, 12))) return "video/mp4";
  if (b.length >= 5 && ascii(0, 5) === "%PDF-") return "application/pdf";
  return null;
}

// ---- metadata stripping and dimensions (no dependencies) ----

const broken = (what: string): never => { throw new BoardError(`not a valid ${what} file`, "invalid", "attach the original file, not a renamed or cut one"); };
const u16be = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const u32be = (b: Uint8Array, i: number) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
const u16le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const u24le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32le = (b: Uint8Array, i: number) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + ((b[i + 3] << 24) >>> 0);
const join = (parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };

export interface Image { bytes: Uint8Array; width: number | null; height: number | null }

const PNG_DROP = new Set(["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]);
function png(b: Uint8Array): Image {
  const parts = [b.subarray(0, 8)];
  let i = 8, width: number | null = null, height: number | null = null, ended = false;
  while (i + 12 <= b.length && !ended) {
    const len = u32be(b, i), type = String.fromCharCode(...b.subarray(i + 4, i + 8)), end = i + 12 + len;
    if (end > b.length) broken("PNG");
    if (type === "IHDR") { width = u32be(b, i + 8); height = u32be(b, i + 12); }
    if (!PNG_DROP.has(type)) parts.push(b.subarray(i, end));
    ended = type === "IEND";
    i = end;
  }
  if (!ended || width == null) broken("PNG");
  return { bytes: join(parts), width, height };
}

// JPEG: keep JFIF (APP0), an ICC profile (APP2) and Adobe's colour marker (APP14); drop EXIF and XMP (APP1), IPTC
// (APP13), the other application segments and comments. The orientation flag goes with EXIF.
function jpeg(b: Uint8Array): Image {
  const parts = [b.subarray(0, 2)];
  let i = 2, width: number | null = null, height: number | null = null;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) broken("JPEG");
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; } // fill byte
    if (m === 0xd9) { parts.push(b.subarray(i, i + 2)); i += 2; break; }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { parts.push(b.subarray(i, i + 2)); i += 2; continue; }
    const len = u16be(b, i + 2), end = i + 2 + len;
    if (len < 2 || end > b.length) broken("JPEG");
    if (m === 0xda) { parts.push(b.subarray(i)); i = b.length; break; } // start of scan: the image data and the rest
    if ((m >= 0xc0 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) { height = u16be(b, i + 5); width = u16be(b, i + 7); }
    const app = m >= 0xe0 && m <= 0xef, icc = m === 0xe2 && String.fromCharCode(...b.subarray(i + 4, i + 15)) === "ICC_PROFILE";
    if (!(m === 0xfe || (app && m !== 0xe0 && m !== 0xee && !icc))) parts.push(b.subarray(i, end));
    i = end;
  }
  if (width == null) broken("JPEG");
  return { bytes: join(parts), width, height };
}

// WebP: drop the EXIF and XMP chunks and clear their flags in VP8X; the RIFF size is written again.
function webp(b: Uint8Array): Image {
  const parts: Uint8Array[] = [];
  let i = 12, width: number | null = null, height: number | null = null;
  while (i + 8 <= b.length) {
    const fourcc = String.fromCharCode(...b.subarray(i, i + 4)), len = u32le(b, i + 4), end = i + 8 + len + (len & 1);
    if (i + 8 + len > b.length) broken("WebP");
    const d = i + 8;
    if (fourcc === "VP8X") { width = u24le(b, d + 4) + 1; height = u24le(b, d + 7) + 1; }
    else if (fourcc === "VP8 " && width == null) { width = u16le(b, d + 6) & 0x3fff; height = u16le(b, d + 8) & 0x3fff; }
    else if (fourcc === "VP8L" && width == null) { const v = u32le(b, d + 1); width = (v & 0x3fff) + 1; height = ((v >>> 14) & 0x3fff) + 1; }
    if (fourcc === "VP8X") { const c = b.slice(i, Math.min(end, b.length)); c[8] &= ~0x0c; parts.push(c); }
    else if (fourcc !== "EXIF" && fourcc !== "XMP ") parts.push(b.subarray(i, Math.min(end, b.length)));
    i = end;
  }
  if (width == null) broken("WebP");
  const body = join(parts), head = new Uint8Array(12);
  head.set(b.subarray(0, 12));
  new DataView(head.buffer).setUint32(4, body.length + 4, true);
  return { bytes: join([head, body]), width, height };
}

// GIF: drop comment extensions and application extensions other than the looping ones (NETSCAPE2.0, ANIMEXTS1.0).
function gif(b: Uint8Array): Image {
  const width = u16le(b, 6), height = u16le(b, 8);
  const tableLen = (flags: number) => (flags & 0x80 ? 3 * (1 << ((flags & 7) + 1)) : 0);
  let i = 13 + tableLen(b[10]);
  const parts = [b.subarray(0, i)];
  const blocks = (from: number) => { let j = from; while (j < b.length && b[j] !== 0) j += b[j] + 1; if (j >= b.length) broken("GIF"); return j + 1; };
  let ended = false;
  while (i < b.length && !ended) {
    const t = b[i];
    if (t === 0x3b) { parts.push(b.subarray(i, i + 1)); ended = true; break; }
    if (t === 0x2c) { const start = i, end = blocks(i + 10 + tableLen(b[i + 9]) + 1); parts.push(b.subarray(start, end)); i = end; continue; }
    if (t !== 0x21) broken("GIF");
    const label = b[i + 1], end = blocks(i + 2);
    const appId = label === 0xff ? String.fromCharCode(...b.subarray(i + 3, i + 14)) : "";
    const keep = label !== 0xfe && (label !== 0xff || appId === "NETSCAPE2.0" || appId === "ANIMEXTS1.0");
    if (keep) parts.push(b.subarray(i, end));
    i = end;
  }
  if (!ended) broken("GIF");
  return { bytes: join(parts), width, height };
}

/** An image without its metadata, and its size in pixels. */
export function stripImage(b: Uint8Array, mime: Mime): Image {
  if (mime === "image/png") return png(b);
  if (mime === "image/jpeg") return jpeg(b);
  if (mime === "image/webp") return webp(b);
  if (mime === "image/gif") return gif(b);
  return { bytes: b, width: null, height: null };
}

// ---- the store ----

/** The board home's media folder: beside the database (CHAOS_MEDIA_DIR overrides), never inside a repo. */
export function mediaDir(db: Database): string {
  if (process.env.CHAOS_MEDIA_DIR) return resolve(process.env.CHAOS_MEDIA_DIR);
  const f = (db as any).filename as string | undefined;
  return f && f !== ":memory:" && f !== "" ? `${dirname(resolve(f))}/media` : `${tmpdir()}/chaos-media-${process.pid}`;
}
const fileOf = (db: Database, sha: string, mime: Mime) => `${mediaDir(db)}/${sha}.${TYPES[mime].ext}`;
export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

export interface Stored { sha256: string; mime: Mime; bytes: number; width: number | null; height: number | null; path: string }

/** Put a file in the store: checked, stripped, hashed, written once (the same bytes again are the same file). */
export function storeFile(db: Database, path: string): Stored {
  const p = resolve(String(path ?? ""));
  if (!path || !existsSync(p) || !statSync(p).isFile()) throw new BoardError(`no file at ${path}`, "not_found", "pass the path of an image, a clip or a PDF");
  const size = statSync(p).size, biggest = Math.max(...(Object.keys(CAP_SETTING) as Cls[]).map((c) => capBytes(db, c)));
  if (size > biggest) throw new BoardError(`${path} is ${(size / MB).toFixed(1)} MB, over every cap`, "invalid", "attach a smaller file, or the owner raises media.max_* in settings");
  const raw = new Uint8Array(readFileSync(p));
  const mime = sniff(raw);
  if (!mime) throw new BoardError(`${path} is not a png, jpg, webp, gif, mp4 or pdf (by its bytes)`, "invalid", "convert it to one of those; the name doesn't count");
  const cls = TYPES[mime].cls, cap = capBytes(db, cls);
  if (raw.length > cap) throw new BoardError(`${path} is ${(raw.length / MB).toFixed(1)} MB, over the ${cls} cap of ${cap / MB} MB`, "invalid", `shrink it, or the owner raises ${CAP_SETTING[cls]}`);
  const img = cls === "image" ? stripImage(raw, mime) : { bytes: raw, width: null, height: null };
  const sha = sha256(img.bytes), out = fileOf(db, sha, mime);
  if (!existsSync(out) || sha256(readFileSync(out)) !== sha) {
    mkdirSync(mediaDir(db), { recursive: true, mode: 0o700 });
    const tmp = `${out}.${process.pid}.tmp`;
    writeFileSync(tmp, img.bytes, { mode: 0o600 });
    renameSync(tmp, out);
    chmodSync(out, 0o600);
  }
  return { sha256: sha, mime, bytes: img.bytes.length, width: img.width, height: img.height, path: out };
}

// ---- the ledger ----

type Action = "attach" | "rm" | "clean";
export interface LedgerRow {
  id: number; at: number; actor: string; action: Action; sha256: string; mime: string; bytes: number; width: number | null; height: number | null;
  kind: string; target: number | null; caption: string; reason: string; prev: string; hash: string;
}
const FIELDS = ["at", "actor", "action", "sha256", "mime", "bytes", "width", "height", "kind", "target", "caption", "reason"] as const;
const digest = (prev: string, r: Record<string, unknown>) => createHash("sha256").update(`${prev}\n${JSON.stringify(FIELDS.map((f) => r[f] ?? null))}`).digest("hex");

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS media_ledger (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, sha256 TEXT NOT NULL,
      mime TEXT NOT NULL DEFAULT '', bytes INTEGER NOT NULL DEFAULT 0, width INTEGER, height INTEGER, kind TEXT NOT NULL DEFAULT '', target INTEGER,
      caption TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', prev TEXT NOT NULL, hash TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS media_ledger_sha ON media_ledger (sha256);
    CREATE INDEX IF NOT EXISTS media_ledger_target ON media_ledger (kind, target);
    CREATE TRIGGER IF NOT EXISTS media_ledger_no_update BEFORE UPDATE ON media_ledger BEGIN SELECT RAISE(ABORT, 'the media ledger is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS media_ledger_no_delete BEFORE DELETE ON media_ledger BEGIN SELECT RAISE(ABORT, 'the media ledger is append-only'); END;
    CREATE TABLE IF NOT EXISTS media_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
}
const ready = (db: Database) => { if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'media_ledger'").get()) ensure(db); };

function append(db: Database, r: Omit<LedgerRow, "id" | "prev" | "hash">): number {
  ensure(db);
  const write = () => {
    const prev = db.query<{ value: string }, []>("SELECT value FROM media_meta WHERE key = 'head'").get()?.value ?? "";
    const hash = digest(prev, r);
    const id = Number(db.run(`INSERT INTO media_ledger (${FIELDS.join(", ")}, prev, hash) VALUES (${FIELDS.map(() => "?").join(", ")}, ?, ?)`,
      [...FIELDS.map((f) => (r as any)[f] ?? null), prev, hash]).lastInsertRowid);
    db.run("INSERT INTO media_meta (key, value) VALUES ('head', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [hash]);
    return id;
  };
  return db.inTransaction ? write() : db.transaction(write).immediate();
}

/** Walk the chain: ok, or the first row that doesn't hold. */
export function verifyChain(db: Database): { ok: true; rows: number } | { ok: false; at: number | null; why: string } {
  ready(db);
  let prev = "", n = 0;
  for (const r of db.query<LedgerRow, []>("SELECT * FROM media_ledger ORDER BY id").iterate()) {
    if (r.prev !== prev) return { ok: false, at: r.id, why: `M${r.id} doesn't follow the row before it (a row removed or inserted)` };
    if (digest(prev, r as any) !== r.hash) return { ok: false, at: r.id, why: `M${r.id} was changed after it was written` };
    prev = r.hash; n++;
  }
  const head = db.query<{ value: string }, []>("SELECT value FROM media_meta WHERE key = 'head'").get()?.value ?? "";
  if (head !== prev) return { ok: false, at: null, why: "the media ledger ends before its recorded head (rows removed from the end)" };
  return { ok: true, rows: n };
}

// ---- reading ----

export interface Link { ledger: number; kind: Target; target: number; caption: string; by: string; at: number; item: number | null; project: string }
export interface Attachment { sha256: string; mime: string; ext: string; bytes: number; width: number | null; height: number | null; url: string; first_at: number; first_by: string; links: Link[] }

const byOf = (actor: string) => (actor === "cli:owner" || actor === "cli" || actor === "ui" ? "owner" : actor.replace(/^(?:cli|mcp):/, ""));
const extOf = (mime: string) => (TYPES as Record<string, { ext: string }>)[mime]?.ext ?? "bin";

/** The item a link belongs to (a report's item, an approval's item), and its project: a decision's, else the item's table. */
function placeOf(db: Database, kind: string, target: number): { item: number | null; project: string } {
  const has = (t: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  const tableOf = (id: number | null) => (id == null ? "" : db.query<{ name: string }, [number]>("SELECT t.name FROM items i JOIN tables t ON t.id = i.table_id WHERE i.id = ?").get(id)?.name ?? "");
  let item: number | null = null;
  if (kind === "item" || kind === "goal") item = target;
  else if (kind === "report" && has("item_reports")) item = db.query<{ item_id: number }, [number]>("SELECT item_id FROM item_reports WHERE id = ?").get(target)?.item_id ?? null;
  else if (kind === "approval" && has("approvals")) item = db.query<{ item_id: number }, [number]>("SELECT item_id FROM approvals WHERE id = ?").get(target)?.item_id ?? null;
  else if (kind === "run" && has("runs")) item = db.query<{ item: number | null }, [number]>("SELECT item FROM runs WHERE id = ?").get(target)?.item ?? null;
  if (kind === "decision" && has("decisions")) return { item: null, project: db.query<{ project: string }, [number]>("SELECT project FROM decisions WHERE id = ?").get(target)?.project ?? "" };
  return { item, project: tableOf(item) };
}

/** Every file still on the board (not removed or cleaned), with its links, newest first. */
export function live(db: Database): Attachment[] {
  ready(db);
  const rows = db.query<LedgerRow, []>("SELECT * FROM media_ledger ORDER BY id").all();
  const out = new Map<string, Attachment>();
  for (const r of rows) {
    if (r.action !== "attach") { out.delete(r.sha256); continue; }
    const a = out.get(r.sha256) ?? { sha256: r.sha256, mime: r.mime, ext: extOf(r.mime), bytes: r.bytes, width: r.width, height: r.height, url: `/api/media/file/${r.sha256}.${extOf(r.mime)}`, first_at: r.at, first_by: byOf(r.actor), links: [] };
    if (r.kind && r.target != null) a.links.push({ ledger: r.id, kind: r.kind as Target, target: r.target, caption: r.caption, by: byOf(r.actor), at: r.at, ...placeOf(db, r.kind, r.target) });
    out.set(r.sha256, a);
  }
  return [...out.values()].sort((a, b) => Math.max(...b.links.map((l) => l.at), b.first_at) - Math.max(...a.links.map((l) => l.at), a.first_at));
}

/** One file by its hash or a unique prefix of at least 8 characters. */
export function find(db: Database, ref: string): Attachment {
  const s = String(ref ?? "").trim().toLowerCase().replace(/\.[a-z0-9]+$/, "");
  if (!/^[0-9a-f]{8,64}$/.test(s)) throw new BoardError(`"${ref}" is not a media hash`, "invalid", "pass the sha256 or its first 8+ characters (chaos media list)");
  const hits = live(db).filter((a) => a.sha256.startsWith(s));
  if (!hits.length) throw new BoardError(`no attachment ${s}`, "not_found", "chaos media list");
  if (hits.length > 1) throw new BoardError(`${s} matches ${hits.length} attachments`, "invalid", "pass more of the hash");
  return hits[0];
}

/** The files linked to one row (and, for an item, to its reports and approvals). */
export function forTarget(db: Database, kind: Target, id: number): Attachment[] {
  return live(db).filter((a) => a.links.some((l) => (l.kind === kind && l.target === id) || (kind === "item" && l.item === id)));
}

// ---- the local board's address ----

/** A host that reaches this machine's loopback (DEFAULTS.loopbackHosts). */
const isLoopback = (h: string) => (DEFAULTS.loopbackHosts as readonly string[]).includes(h.toLowerCase());
const hostOf = (u: string) => { try { return new URL(u).hostname; } catch { return ""; } };
/** The board's own address, as up.ts reaches it: a wildcard bind on the loopback. */
export const boardUrl = () => `http://${CONFIG.bind === "0.0.0.0" ? DEFAULTS.bind : CONFIG.bind}:${CONFIG.port}`;

// ---- attaching ----

/** Does the row exist? Throws not_found when it doesn't. */
function checkTarget(db: Database, kind: Target, id: number) {
  const q = (sql: string) => { try { return !!db.query(sql).get(id as any); } catch { return false; } };
  const ok = kind === "item" ? q("SELECT 1 FROM items WHERE id = ?") : kind === "goal" ? q("SELECT 1 FROM items WHERE id = ? AND kind = 'goal'")
    : kind === "report" ? q("SELECT 1 FROM item_reports WHERE id = ?") : kind === "decision" ? q("SELECT 1 FROM decisions WHERE id = ?")
    : kind === "run" ? q("SELECT 1 FROM runs WHERE id = ?") : q("SELECT 1 FROM approvals WHERE id = ?");
  if (!ok) throw new BoardError(`no ${kind} ${id}`, "not_found", kind === "goal" ? "chaos goals lists them" : kind === "decision" ? "chaos decisions" : "check the id");
}

/** Where an attachment could travel: a row that links out (a pull request, a remote page). Empty when it stays here. */
export function outward(db: Database, kind: Target, id: number): string {
  const { item } = placeOf(db, kind, id);
  if (item == null) return "";
  const i = db.query<{ key: string | null; link: string }, [number]>("SELECT key, link FROM items WHERE id = ?").get(item);
  if (!i) return "";
  if (/^(pr|mr):/i.test(i.key ?? "") || (/^https?:\/\//i.test(i.link ?? "") && !isLoopback(hostOf(i.link)))) return i.link || i.key || "";
  return "";
}
export const privacyWarning = (where: string) => `#private: attachments stay on this board; ${where} is outside it, so don't paste or push the file there`;

export interface Attached extends Stored { ledger: number; kind: Target; target: number; caption: string; warning?: string; already?: true }

/** Store a file and link it to a row: one ledger row. */
export function attach(db: Database, ctx: Ctx, a: { kind: string; id: number; file: string; caption?: string }): Attached {
  if (!(TARGETS as readonly string[]).includes(a.kind)) throw new BoardError(`can't attach to "${a.kind}"`, "invalid", `one of ${TARGETS.join(", ")}`);
  const kind = a.kind as Target;
  checkTarget(db, kind, a.id);
  const s = storeFile(db, a.file);
  const caption = redact(String(a.caption ?? "").trim()).slice(0, 300);
  const same = live(db).find((f) => f.sha256 === s.sha256)?.links.find((l) => l.kind === kind && l.target === a.id);
  if (same) return { ...s, ledger: same.ledger, kind, target: a.id, caption: same.caption, already: true };
  const ledger = append(db, { at: nowS(), actor: ctx.actor, action: "attach", sha256: s.sha256, mime: s.mime, bytes: s.bytes, width: s.width, height: s.height, kind, target: a.id, caption, reason: ctx.reason ?? "" });
  const where = outward(db, kind, a.id);
  const it = placeOf(db, kind, a.id).item;
  if (it != null) try { logEvent(db, ctx, { item: it }, `attached ${s.mime} ${s.sha256.slice(0, 8)} to ${kind} ${a.id}${caption ? `: ${caption}` : ""}`); } catch {}
  return { ...s, ledger, kind, target: a.id, caption, ...(where ? { warning: privacyWarning(where) } : {}) };
}

const isOwner = (ctx: Ctx) => ctx.role === "owner" && !ctx.granted;

/** Remove a file for good (the owner only): the bytes go, a tombstone row stays. */
export function remove(db: Database, ctx: Ctx, ref: string, action: Action = "rm", reason = ""): { removed: string; ledger: number } {
  if (!isOwner(ctx)) throw new BoardError("only the owner removes an attachment", "forbidden", `the owner types: chaos media rm ${String(ref).slice(0, 12)}`);
  const f = find(db, ref);
  const ledger = append(db, { at: nowS(), actor: ctx.actor, action, sha256: f.sha256, mime: f.mime, bytes: f.bytes, width: f.width, height: f.height, kind: "", target: null, caption: "", reason: reason || ctx.reason || "" });
  rmSync(fileOf(db, f.sha256, f.mime as Mime), { force: true });
  return { removed: f.sha256, ledger };
}

// ---- verify ----

export interface VerifyOut { ok: boolean; chain: ReturnType<typeof verifyChain>; files: number; bad: { sha256: string; why: string }[]; orphans: string[]; decisions: { ok: boolean; why?: string } }

/** Re-hash every live file, walk the media chain, and check the decision rows' hashes against the ledger. */
export function verify(db: Database): VerifyOut {
  const chain = verifyChain(db);
  const files = live(db), bad: VerifyOut["bad"] = [];
  for (const f of files) {
    const p = fileOf(db, f.sha256, f.mime as Mime);
    if (!existsSync(p)) { bad.push({ sha256: f.sha256, why: "the file is missing" }); continue; }
    const b = readFileSync(p);
    if (sha256(b) !== f.sha256) bad.push({ sha256: f.sha256, why: "the file's bytes changed: it no longer matches its hash" });
    else if (b.length !== f.bytes) bad.push({ sha256: f.sha256, why: "the file's size changed" });
  }
  const known = new Set(files.map((f) => `${f.sha256}.${f.ext}`));
  const dir = mediaDir(db);
  const orphans = existsSync(dir) ? readdirSync(dir).filter((n) => /^[0-9a-f]{64}\.[a-z0-9]+$/.test(n) && !known.has(n)) : [];
  let decisions: VerifyOut["decisions"] = { ok: true };
  try {
    const { verify: verifyDecisions } = require("./decisions") as typeof import("./decisions");
    const d = verifyDecisions(db);
    if (!d.ok) decisions = { ok: false, why: d.why };
    else {
      const ever = new Set(db.query<{ sha256: string }, []>("SELECT DISTINCT sha256 FROM media_ledger").all().map((r) => r.sha256));
      for (const r of db.query<{ id: number; media: string }, []>("SELECT id, media FROM decisions WHERE media != ''").all())
        for (const s of r.media.split(",")) if (!ever.has(s)) { decisions = { ok: false, why: `D${r.id} names ${s.slice(0, 12)}, which the media ledger never recorded` }; break; }
    }
  } catch (e) { if (!String((e as Error).message).includes("no such column")) decisions = { ok: false, why: (e as Error).message }; }
  return { ok: chain.ok && !bad.length && decisions.ok, chain, files: files.length, bad, orphans, decisions };
}

// ---- cleanup: an agent asks, the owner applies ----

/** "Open" rows keep a file: an open item or goal (and its reports and approvals), a live decision, a run in flight. */
function openLink(db: Database, l: Link): boolean {
  const q = <T>(sql: string, id: number) => { try { return db.query<T, [number]>(sql).get(id); } catch { return null; } };
  if (l.kind === "decision") {
    const later = q<{ id: number }>("SELECT id FROM decisions WHERE supersedes = ?", l.target);
    const st = q<{ status: string }>("SELECT status FROM decisions WHERE id = ?", l.target)?.status;
    return !later && st != null && st !== "applied" && st !== "reversed";
  }
  if (l.kind === "run") return ["running", "stale"].includes(q<{ state: string }>("SELECT state FROM runs WHERE id = ?", l.target)?.state ?? "");
  if (l.kind === "approval") { const a = q<{ c: number | null; v: number | null }>("SELECT closed_at AS c, void_at AS v FROM approvals WHERE id = ?", l.target); if (a && a.c == null && a.v == null) return true; }
  return l.item != null && q<{ status: string }>("SELECT status FROM items WHERE id = ?", l.item)?.status === "open";
}

export interface CleanPlan { older_than_d: number; files: { sha256: string; mime: string; bytes: number; age_d: number }[] }

/** Files older than N days that no open row links. */
export function cleanable(db: Database, olderThanD: number, now = nowS()): CleanPlan {
  const files = live(db).filter((f) => {
    const newest = Math.max(f.first_at, ...f.links.map((l) => l.at));
    return now - newest >= olderThanD * 86_400 && !f.links.some((l) => openLink(db, l));
  }).map((f) => ({ sha256: f.sha256, mime: f.mime, bytes: f.bytes, age_d: Math.floor((now - Math.max(f.first_at, ...f.links.map((l) => l.at))) / 86_400) }));
  return { older_than_d: olderThanD, files };
}

const host = () => require("node:os").hostname().split(".")[0].toLowerCase() as string;
export function requestClean(db: Database, ctx: Ctx, olderThanD: number, now = nowS()) {
  if (!Number.isInteger(olderThanD) || olderThanD < 1) throw new BoardError("--older-than must be a whole number of days, 1 or more", "invalid", "chaos media clean request --older-than 30");
  const plan = cleanable(db, olderThanD, now);
  if (!plan.files.length) return { request: null, files: 0, compact: `nothing to clean: no attachment older than ${olderThanD} d is free of open rows` };
  ensureRequests(db);
  db.run("UPDATE resource_requests SET state = 'superseded' WHERE kind = 'media' AND verb = 'clean' AND state = 'pending'");
  const id = Number(db.run("INSERT INTO resource_requests (kind, verb, host, by, reason, plan, at, expires_at) VALUES ('media', 'clean', ?, ?, ?, ?, ?, ?)",
    [host(), byOf(ctx.actor), ctx.reason ?? "", JSON.stringify(plan), now, now + 7 * 86_400]).lastInsertRowid);
  const mb = plan.files.reduce((n, f) => n + f.bytes, 0) / MB;
  return { request: id, files: plan.files.length, bytes: plan.files.reduce((n, f) => n + f.bytes, 0), apply: `chaos media clean --request ${id} --apply`,
    compact: `request ${id}: ${plan.files.length} attachment${plan.files.length === 1 ? "" : "s"} (${mb.toFixed(1)} MB) older than ${olderThanD} d, no open row\n  the owner applies: chaos media clean --request ${id} --apply` };
}

export function pendingCleans(db: Database, now = nowS()) {
  ensureRequests(db);
  return db.query<any, []>("SELECT * FROM resource_requests WHERE kind = 'media' AND verb = 'clean' AND state = 'pending' ORDER BY id").all()
    .map((r) => ({ id: r.id as number, by: r.by as string, reason: r.reason as string, at: r.at as number, expired: now > r.expires_at, plan: JSON.parse(r.plan) as CleanPlan }));
}

/** The owner applies a request: each file is checked again (still old, still free of open rows) and removed. */
export function applyClean(db: Database, ctx: Ctx, id: number, now = nowS()) {
  if (!isOwner(ctx)) throw new BoardError("only the owner applies a media cleanup", "forbidden", `the owner types: chaos media clean --request ${id} --apply`);
  const r = pendingCleans(db, now).find((x) => x.id === id);
  if (!r) throw new BoardError(`no pending media cleanup ${id}`, "not_found", "chaos cleanup lists the pending ones");
  if (r.expired) throw new BoardError(`media cleanup ${id} expired`, "conflict", "ask again: chaos media clean request --older-than N");
  const still = new Set(cleanable(db, r.plan.older_than_d, now).files.map((f) => f.sha256));
  const removed: string[] = [], skipped: string[] = [];
  for (const f of r.plan.files) {
    if (!still.has(f.sha256)) { skipped.push(f.sha256); continue; }
    remove(db, ctx, f.sha256, "clean", `cleanup request ${id}`);
    removed.push(f.sha256);
  }
  db.run("UPDATE resource_requests SET state = 'applied', result = ? WHERE id = ?", [JSON.stringify({ removed, skipped }), id]);
  return { request: id, removed: removed.length, skipped: skipped.length, compact: `removed ${removed.length}, kept ${skipped.length} (changed since the request)` };
}

// ---- capture: a screenshot of the local board ----


/** The URL a page name, a path or a URL means; a remote URL is refused unless the owner allows it. */
export async function shotUrl(page: string, ctx: Ctx, allowRemote = false): Promise<string> {
  const base = boardUrl();
  const p = String(page ?? "").trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(p)) {
    let u: URL;
    try { u = new URL(p); } catch { throw new BoardError(`"${p}" is not a URL`, "invalid", "pass a page (approvals, board, item/12), a path (/approvals#ledger) or a local URL"); }
    if (!/^https?:$/.test(u.protocol)) throw new BoardError(`only http(s) pages, not ${u.protocol}`, "invalid", `chaos shot approvals`);
    if (!isLoopback(u.hostname) && !(allowRemote && isOwner(ctx))) throw new BoardError(`chaos shot captures the local board, not ${u.hostname}`, "forbidden", "pass a page of this board (approvals, board, item/12); the owner can add --allow-remote");
    return u.toString();
  }
  if (p.startsWith("/")) return `${base}${p}`;
  const { PAGE_URLS } = await import("./server");
  const hit = PAGE_URLS.find((x) => x !== "/" && x.split("/").pop() === p.split(/[?#]/)[0]);
  return `${base}${hit ? `${hit}${p.slice(p.split(/[?#]/)[0].length)}` : `/${p}`}`;
}

/** The stages of a capture, with how long each took (ms); a timeout names the stage it was in. */
export interface Timing { launch_ms?: number; load_ms?: number; capture_ms?: number }
const STAGE_WORDS: Record<keyof Timing, string> = { launch_ms: "starting the headless browser", load_ms: "loading the page", capture_ms: "capturing" };

/**
 * Screenshot a page with the headless capture driver (scripts/media/cdp.ts) within `timeoutS` seconds
 * (media.shot_timeout_s). Past it, the browser is killed and the error names the stage it was in.
 */
export async function capture(url: string, o: { select?: string; out: string; width?: number; height?: number; timeoutS: number }): Promise<{ path: string; timing: Timing }> {
  const { Page, sleep, headlessShell } = await import("./scripts/media/cdp");
  const timing: Timing = {}, stop = new AbortController();
  let stage: keyof Timing = "launch_ms", t0 = Date.now(), page: InstanceType<typeof Page> | null = null;
  const step = (next: keyof Timing) => { timing[stage] = Date.now() - t0; stage = next; t0 = Date.now(); };
  const expired = new Promise<never>((_, reject) => {
    const t = setTimeout(() => { stop.abort(); reject(new BoardError(`chaos shot gave up after ${o.timeoutS} s while ${STAGE_WORDS[stage]}`, "conflict",
      stage === "launch_ms" ? "the browser didn't start: set CHAOS_BROWSER to a Chromium-family binary, or raise media.shot_timeout_s" : `is the board up at ${url}? Raise media.shot_timeout_s for a slow page`, { timing })); }, o.timeoutS * 1000);
    stop.signal.addEventListener("abort", () => clearTimeout(t), { once: true });
  });
  const run = async () => {
    const free = Bun.serve({ port: 0, fetch: () => new Response() }), cdpPort = free.port; free.stop(true); // a debugging port nobody holds
    page = await Page.launch({ width: o.width ?? 1440, height: o.height ?? 900, scale: 2, port: cdpPort, signal: stop.signal, bin: process.env.CHAOS_BROWSER || headlessShell() || undefined });
    step("load_ms");
    await page.goto(url, 1200);
    step("capture_ms");
    let clip: object | undefined;
    if (o.select) {
      await page.until(`!!document.querySelector(${JSON.stringify(o.select)})`, 8000).catch(() => {});
      const box = await page.eval<{ x: number; y: number; width: number; height: number } | null>(`(() => { const e = document.querySelector(${JSON.stringify(o.select)}); if (!e) return null; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height }; })()`);
      if (!box || !box.width || !box.height) throw new BoardError(`nothing on the page matches ${o.select}`, "not_found", "check the selector in the browser's inspector");
      await sleep(200);
      clip = { ...box, scale: 1 };
    }
    const r = await page.send("Page.captureScreenshot", { format: "png", ...(clip ? { clip, captureBeyondViewport: true } : { captureBeyondViewport: false }) });
    if (!r?.data) throw new BoardError("the browser returned no image", "conflict", "try again; raise media.shot_timeout_s for a slow page");
    writeFileSync(o.out, Buffer.from(r.data, "base64"), { mode: 0o600 });
    step("capture_ms");
    return { path: o.out, timing };
  };
  try { return await Promise.race([run(), expired]); }
  catch (e) { if (e instanceof BoardError) throw e; throw new BoardError(`chaos shot failed while ${STAGE_WORDS[stage]}: ${(e as Error).message}`, "conflict", "set CHAOS_BROWSER to a Chromium-family binary, or check that the board is up", { timing }); }
  finally { stop.abort(); (page as any)?.close(); }
}

// ---- commands ----

const s = (description: string, e?: string[]) => ({ type: "string" as const, description, ...(e ? { enum: e } : {}) });
const n = (description: string) => ({ type: "integer" as const, description });
const b = (description: string) => ({ type: "boolean" as const, description });
const kb = (x: number) => (x >= MB ? `${(x / MB).toFixed(1)} MB` : `${Math.ceil(x / 1024)} KB`);
const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const lineOf = (f: Attachment) => `${f.sha256.slice(0, 12)}  ${f.mime.padEnd(15)} ${kb(f.bytes).padStart(8)}${f.width ? `  ${f.width}×${f.height}` : ""}  ${day(f.first_at)} ${f.first_by}  ${f.links.map((l) => `${l.kind} ${l.target}${l.caption ? ` "${l.caption.slice(0, 40)}"` : ""}`).join(", ")}`;
const shown = ({ path: _p, ...x }: Attached) => x;
const attachedLine = (x: Attached) => `${x.already ? "already attached" : "attached"} ${x.sha256.slice(0, 12)} (${x.mime}, ${kb(x.bytes)}${x.width ? `, ${x.width}×${x.height}` : ""}) to ${x.kind} ${x.target}${x.warning ? `\n  ${x.warning}` : ""}`;

export const COMMANDS: Command[] = [
  {
    name: "attach", tool: "attach", write: true,
    summary: "Attach a screenshot, image, short clip or PDF to a row (item, report, decision, run, goal, approval): stored content-addressed on this board, metadata stripped, its hash in the media ledger.",
    props: { kind: s("what it attaches to", [...TARGETS]), id: n("the row's id (an item, report, decision D<n>, run, goal or approval)"), file: s("the file's path (png, jpg, webp, gif, mp4, pdf)"), caption: s("one line on what it shows") },
    required: ["kind", "id", "file"], positional: ["kind", "id", "file"],
    run: (db, a, ctx) => { const x = attach(db, ctx, { kind: a.kind, id: Number(String(a.id).replace(/^D/i, "")), file: a.file, caption: a.caption }); return { attachment: shown(x), compact: attachedLine(x) }; },
  },
  {
    name: "media.list", tool: "media_list",
    summary: "The attachments on this board, newest first: hash, type, size, who attached them and what they are linked to. Filter by --kind, --id, --project or --since (days).",
    props: { kind: s("only those linked to this kind of row", [...TARGETS]), id: n("only those linked to this row (with --kind; an item includes its reports)"), project: s("only those whose row is in this project (a decision's project, an item's table)"), since: n("only those attached in the last N days") },
    run: (db, a) => {
      const since = a.since ? nowS() - a.since * 86_400 : 0;
      let rows = live(db);
      if (a.kind && a.id != null) rows = forTarget(db, a.kind, a.id);
      else if (a.kind) rows = rows.filter((f) => f.links.some((l) => l.kind === a.kind));
      if (a.project) rows = rows.filter((f) => f.links.some((l) => l.project === a.project));
      if (since) rows = rows.filter((f) => f.links.some((l) => l.at >= since) || f.first_at >= since);
      return { attachments: rows, compact: rows.length ? rows.map(lineOf).join("\n") : "no attachments" };
    },
  },
  {
    name: "media.show", tool: "media_show", summary: "One attachment by its hash (or 8+ leading characters): its facts, its file path on this machine, and every row it is linked to.",
    props: { sha: s("the sha256 or its first 8+ characters") }, required: ["sha"], positional: ["sha"],
    run: (db, a) => { const f = find(db, a.sha); const path = fileOf(db, f.sha256, f.mime as Mime); return { attachment: { ...f, path }, compact: `${lineOf(f)}\n  ${path}\n  ${boardUrl()}${f.url}` }; },
  },
  {
    name: "media.open", summary: "Where an attachment opens: the board URL and its file; --go opens it on this machine.",
    props: { sha: s("the sha256 or its first 8+ characters"), go: b("open it (default: just say where)") }, required: ["sha"], positional: ["sha"],
    run: async (db, a) => {
      const f = find(db, a.sha), path = fileOf(db, f.sha256, f.mime as Mime), url = `${boardUrl()}${f.url}`;
      if (a.go) { try { await Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", path], { stdout: "ignore", stderr: "ignore" }).exited; } catch { throw new BoardError("no opener on this machine", "invalid", url); } }
      return { url, path, opened: !!a.go, compact: `${url}\n${path}` };
    },
  },
  {
    name: "media.rm", tool: "media_rm", write: true, summary: "Remove an attachment for good: its file goes, a tombstone row stays in the media ledger. The owner only.",
    props: { sha: s("the sha256 or its first 8+ characters") }, required: ["sha"], positional: ["sha"],
    run: (db, a, ctx) => { const r = remove(db, ctx, a.sha); return { ...r, compact: `removed ${r.removed.slice(0, 12)} (tombstone M${r.ledger})` }; },
  },
  {
    name: "media.verify", tool: "media_verify", summary: "Re-hash every attachment and walk the media ledger's chain and the decision rows' hashes: a swapped, edited or missing file shows here.",
    props: {},
    run: (db) => {
      const v = verify(db);
      const lines = [v.ok ? `ok: ${v.files} file${v.files === 1 ? "" : "s"}, media ledger intact (${v.chain.ok ? v.chain.rows : "?"} rows), decision hashes match` : "NOT OK",
        ...(!v.chain.ok ? [`  media ledger: ${v.chain.why}`] : []), ...v.bad.map((x) => `  ${x.sha256.slice(0, 12)}: ${x.why}`),
        ...(!v.decisions.ok ? [`  decisions: ${v.decisions.why}`] : []), ...(v.orphans.length ? [`  ${v.orphans.length} file(s) in the folder with no ledger row (not attached; a cleanup removes them)`] : [])];
      return { ...v, compact: lines.join("\n") };
    },
  },
  {
    name: "media.clean.request", tool: "media_clean_request", write: true,
    summary: "Ask the owner to remove attachments older than N days that no open row links (an open item or goal, a live decision, a run in flight, an open approval). Request only: the owner applies.",
    props: { older_than: n("days since the file was last attached") }, required: ["older_than"],
    run: (db, a, ctx) => requestClean(db, ctx, a.older_than),
  },
  {
    name: "media.clean", tool: "media_clean", write: true, summary: "Apply a media cleanup request (the owner only): each file is checked again and removed; a tombstone row stays for each.",
    props: { request: n("the request id (chaos cleanup)"), apply: b("true to remove; without it, show the plan") }, required: ["request"],
    run: (db, a, ctx) => {
      if (a.apply) return applyClean(db, ctx, a.request);
      const r = pendingCleans(db).find((x) => x.id === a.request);
      if (!r) throw new BoardError(`no pending media cleanup ${a.request}`, "not_found", "chaos cleanup");
      return { request: r, compact: [`request ${r.id} from ${r.by}: ${r.plan.files.length} file(s) older than ${r.plan.older_than_d} d`, ...r.plan.files.map((f) => `  ${f.sha256.slice(0, 12)} ${f.mime} ${kb(f.bytes)} ${f.age_d} d`), `the owner applies: chaos media clean --request ${r.id} --apply`].join("\n") };
    },
  },
  {
    name: "shot", tool: "shot", write: true, noTx: true,
    summary: "Screenshot a page of the local board (a page name, a path or a local URL; --select a CSS selector for one element) with the headless capture driver, and attach it with --attach <kind> <id>. Remote URLs are refused.",
    props: { page: s("a page (approvals, board, item/12), a path (/approvals?d=7#ledger) or a local URL"), select: s("CSS selector: capture only that element"), attach: { type: "array", items: { type: "string" }, description: "attach the shot to a row: --attach item:12" } as any, caption: s("one line on what it shows"), out: s("also keep the PNG at this path"), allow_remote: b("capture a remote URL (the owner only)") },
    required: ["page"], positional: ["page"],
    run: async (db, a, ctx) => {
      // --attach item:12, --attach "item 12", or --attach item 12 (the CLI then hands the id to the page's words).
      let page = String(a.page);
      const target = (a.attach ?? []).flatMap((x: string) => x.split(/[\s:]+/)).filter(Boolean);
      const spill = page.match(/^(\S+)\s+(D?\d+)$/i);
      if (target.length === 1 && spill) { target.push(spill[2]); page = spill[1]; }
      if (target.length && (target.length !== 2 || !(TARGETS as readonly string[]).includes(target[0]) || !/^D?\d+$/i.test(target[1])))
        throw new BoardError("--attach takes a kind and an id", "invalid", "chaos shot approvals --attach item:12");
      const url = await shotUrl(page, ctx, !!a.allow_remote);
      const out = a.out ? resolve(a.out) : `${tmpdir()}/chaos-shot-${Date.now()}.png`;
      const { timing } = await capture(url, { select: a.select, out, timeoutS: Number(getSetting(db, "media.shot_timeout_s")) });
      const took = `took ${((timing.launch_ms ?? 0) + (timing.load_ms ?? 0) + (timing.capture_ms ?? 0)) / 1000} s (browser ${(timing.launch_ms ?? 0) / 1000} s, page ${(timing.load_ms ?? 0) / 1000} s)`;
      if (!target.length) return { url, path: out, timing, compact: `${url} · ${took}\n  saved ${out} (attach it: chaos attach item <id> ${out})` };
      const x = db.transaction(() => attach(db, ctx, { kind: target[0], id: Number(target[1].replace(/^D/i, "")), file: out, caption: a.caption || `screenshot of ${url.replace(/^https?:\/\/[^/]+/, "")}` }))();
      if (!a.out) rmSync(out, { force: true });
      return { url, timing, attachment: shown(x), compact: `${url} · ${took}\n${attachedLine(x)}` };
    },
  },
];

// ---- --attach on the reporting commands ----

/** Add --attach (repeatable) and --caption to a write that reports on a row; `where` names the row it made or touched. */
export function withAttach(c: Command, where: (a: any, out: any) => { kind: Target; id: number }, pre?: (a: any, shas: string[]) => void) {
  c.props = { ...c.props, attach: { type: "array", items: { type: "string" }, description: "a file to attach (png, jpg, webp, gif, mp4, pdf); repeat for more" } as any, ...(c.props.caption ? {} : { caption: { type: "string", description: "one line on what the attached files show" } }) };
  const run = c.run;
  c.run = (db, a, ctx) => {
    const { attach: files = [], caption, ...rest } = a;
    if (!files.length) return run(db, { ...rest, ...(c.props.caption && caption ? { caption } : {}) }, ctx);
    const stored = (files as string[]).map((f) => storeFile(db, f)); // refused before anything is written
    pre?.(rest, stored.map((x) => x.sha256));
    const out: any = run(db, rest, ctx);
    if (out instanceof Promise) throw new BoardError(`${c.name} can't take --attach`, "invalid", "attach afterwards: chaos attach …");
    const t = where(a, out);
    const attached = (files as string[]).map((f) => attach(db, ctx, { kind: t.kind, id: t.id, file: f, caption }));
    const warn = attached.find((x) => x.warning)?.warning;
    const lines = attached.map(attachedLine).map((l) => l.split("\n")[0]);
    return { ...out, attachments: attached.map(shown), ...(typeof out?.compact === "string" ? { compact: [out.compact, ...lines, ...(warn ? [`  ${warn}`] : [])].join("\n") } : {}) };
  };
}

// ---- the page's routes ----

const PUBLIC_HEAD = { "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin", "referrer-policy": "no-referrer" };

export async function handle(db: Database, url: URL, req?: Request): Promise<Response | null> {
  if (url.pathname === "/api/media") {
    const v = verifyChain(db);
    return Response.json({ attachments: live(db), chain: v, caps: { image_mb: capBytes(db, "image") / MB, video_mb: capBytes(db, "video") / MB, pdf_mb: capBytes(db, "pdf") / MB } }, { headers: { "cache-control": "no-cache" } });
  }
  const m = url.pathname.match(/^\/api\/media\/file\/([0-9a-f]{64})\.([a-z0-9]+)$/);
  if (!m) return null;
  const site = req?.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return new Response("not found", { status: 404 });
  let f: Attachment;
  try { f = find(db, m[1]); } catch { return new Response("not found", { status: 404 }); }
  const p = fileOf(db, f.sha256, f.mime as Mime);
  if (!existsSync(p) || f.ext !== m[2]) return new Response("not found", { status: 404 });
  const csp = f.mime === "application/pdf" ? {} : { "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox" };
  return new Response(Bun.file(p), { headers: { "content-type": f.mime, "cache-control": "private, max-age=31536000, immutable", "content-disposition": "inline", ...PUBLIC_HEAD, ...csp } });
}
