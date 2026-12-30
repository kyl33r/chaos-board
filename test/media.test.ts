// Media in the autonomy trail (media.ts, docs/media.md): the store refuses what it doesn't keep, strips image
// metadata before hashing, links one file to many rows, and the hash chains catch a swapped file or an edited row.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { deflateSync } from "node:zlib";
import { closeDb, open, type Ctx } from "../store";
import { call, errorOut } from "../api";
import { classify } from "../perm-classes";
import { mediaDir, sha256, shotUrl, sniff, stripImage, verify } from "../media";
import { setSetting } from "../settings";

const dir = mkdtempSync(`${tmpdir()}/chaos-media-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "cli:pane-a", role: "agent" };
const refusal = async (p: () => unknown) => { try { await p(); } catch (e) { return errorOut(e).error as { code: string; message: string; fix: string }; } throw new Error("not refused"); };

// ---- tiny real images, built here ----
const crc = (b: Uint8Array) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
const chunk = (type: string, data: Uint8Array) => {
  const out = new Uint8Array(12 + data.length), v = new DataView(out.buffer);
  v.setUint32(0, data.length); out.set(new TextEncoder().encode(type), 4); out.set(data, 8); v.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
  return out;
};
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
function png(w: number, h: number, extra: Uint8Array[] = [], shade = 0) {
  const ihdr = new Uint8Array(13), v = new DataView(ihdr.buffer); v.setUint32(0, w); v.setUint32(4, h); ihdr.set([8, 2, 0, 0, 0], 8);
  const raw = new Uint8Array(h * (1 + w * 3)).map((_, i) => (i % (1 + w * 3) === 0 ? 0 : shade));
  return cat(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), ...extra, chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array()));
}
const GPS = "GPS 1.3521 N 103.8198 E";
const text = (k: string, s: string) => chunk("tEXt", new TextEncoder().encode(`${k}\0${s}`));
// A JPEG's markers around a minimal frame: SOI, APP0 JFIF, APP1 EXIF (with a location), COM, SOF0 8x6, SOS, EOI.
function jpeg() {
  const seg = (m: number, body: Uint8Array) => cat(new Uint8Array([0xff, m, (body.length + 2) >> 8, (body.length + 2) & 255]), body);
  const enc = (s: string) => new TextEncoder().encode(s);
  return cat(new Uint8Array([0xff, 0xd8]), seg(0xe0, cat(enc("JFIF\0"), new Uint8Array([1, 1, 0, 0, 1, 0, 1, 0, 0]))), seg(0xe1, cat(enc("Exif\0\0"), enc(GPS))),
    seg(0xfe, enc("taken by someone")), seg(0xc0, new Uint8Array([8, 0, 6, 0, 8, 1, 1, 0x11, 0])), seg(0xda, new Uint8Array([1, 1, 0, 0, 0x3f, 0])), new Uint8Array([0x12, 0x34, 0xff, 0xd9]));
}
const file = (name: string, b: Uint8Array) => { const p = `${dir}/${name}`; writeFileSync(p, b); return p; };

const item = async (title: string, extra: Record<string, unknown> = {}) => ((await call(db, "item.add", { table: "Inbox", title, ...extra }, OWNER)) as any).item.id as number;

describe("the store", () => {
  test("types come from the bytes, not the name: a renamed text file is refused", async () => {
    expect(sniff(png(2, 2))).toBe("image/png");
    expect(sniff(jpeg())).toBe("image/jpeg");
    expect(sniff(new TextEncoder().encode("%PDF-1.7\n"))).toBe("application/pdf");
    const id = await item("type check");
    const e = await refusal(() => call(db, "attach", { kind: "item", id, file: file("fake.png", new TextEncoder().encode("<html>hi</html>")) }, agent));
    expect(e.code).toBe("invalid");
    expect(e.message).toContain("by its bytes");
    expect(await refusal(() => call(db, "attach", { kind: "item", id, file: file("x.svg", new TextEncoder().encode("<svg/>")) }, agent))).toMatchObject({ code: "invalid" });
  });

  test("the size caps refuse an image over its cap, and the setting moves the cap", async () => {
    const id = await item("caps");
    setSetting(db, OWNER, "media.max_image_mb", 1);
    const big = png(4, 4, [text("pad", "x".repeat(1_200_000))]);
    const e = await refusal(() => call(db, "attach", { kind: "item", id, file: file("big.png", big) }, agent));
    expect(e.code).toBe("invalid");
    expect(e.message).toMatch(/over (the image cap|every cap)/);
    setSetting(db, OWNER, "media.max_image_mb", 10);
    const ok = (await call(db, "attach", { kind: "item", id, file: file("big.png", big) }, agent)) as any;
    expect(ok.attachment.bytes).toBeLessThan(big.length); // the text chunk went
  });

  test("EXIF, text chunks and comments are stripped before the hash; the pixels stay", async () => {
    const withMeta = png(3, 2, [text("Comment", GPS), chunk("eXIf", new TextEncoder().encode(GPS)), chunk("tIME", new Uint8Array(7))]);
    const clean = stripImage(withMeta, "image/png");
    expect(Buffer.from(clean.bytes).includes(GPS)).toBe(false);
    expect([clean.width, clean.height]).toEqual([3, 2]);
    expect(clean.bytes).toEqual(png(3, 2)); // exactly the image without its metadata
    const j = stripImage(jpeg(), "image/jpeg");
    expect(Buffer.from(j.bytes).includes(GPS)).toBe(false);
    expect(Buffer.from(j.bytes).includes("taken by")).toBe(false);
    expect(Buffer.from(j.bytes).includes("JFIF")).toBe(true);
    expect([j.width, j.height]).toEqual([8, 6]);

    const id = await item("exif");
    const r = (await call(db, "attach", { kind: "item", id, file: file("meta.png", withMeta), caption: "the screen" }, agent)) as any;
    const stored = readFileSync(`${mediaDir(db)}/${r.attachment.sha256}.png`);
    expect(stored.includes(GPS)).toBe(false);
    expect(sha256(stored)).toBe(r.attachment.sha256);
  });

  test("one file, many rows: the same bytes are one file with a link per row, and the same link twice is one", async () => {
    const a = await item("first"), b = await item("second");
    const p = file("shared.png", png(5, 5, [], 9));
    const x = (await call(db, "attach", { kind: "item", id: a, file: p }, agent)) as any;
    await call(db, "attach", { kind: "item", id: a, file: p }, agent);
    await call(db, "attach", { kind: "item", id: b, file: p }, agent);
    const show = (await call(db, "media.show", { sha: x.attachment.sha256.slice(0, 10) }, agent)) as any;
    expect(show.attachment.links.map((l: any) => [l.kind, l.target])).toEqual([["item", a], ["item", b]]);
    expect(show.attachment.first_by).toBe("pane-a");
  });

  test("an attachment to a row that doesn't exist is refused", async () => {
    expect(await refusal(() => call(db, "attach", { kind: "decision", id: 999, file: file("p.png", png(2, 2)) }, agent))).toMatchObject({ code: "not_found" });
  });
});

describe("--attach on the reporting commands", () => {
  test("item report, item done and decide take --attach; the decision row carries the hashes in its own chain", async () => {
    const id = await item("reported");
    const r = (await call(db, "item.report", { id, text: "pushed the fix", attach: [file("r.png", png(6, 6, [], 3))] }, agent)) as any;
    expect(r.attachments[0]).toMatchObject({ kind: "report", target: r.report });
    expect(r.attachments[0].path).toBeUndefined(); // the local path stays out of results
    const d = (await call(db, "decide", { title: "Ship the gallery", project: "demo", kind: "design", basis: "judgment", recommended: "ship it", chosen: "shipped", attach: [file("d.png", png(7, 7, [], 4))] }, agent)) as any;
    expect(d.decision.media).toBe(d.attachments[0].sha256);
    expect(d.compact).toContain("attached");
    const done = (await call(db, "item.done", { id, evidence: "merged", attach: [file("d2.png", png(8, 8, [], 5))] }, agent)) as any;
    expect(done.attachments[0]).toMatchObject({ kind: "item", target: id });
    expect(verify(db).ok).toBe(true);
  });

  test("a refused file writes nothing: no report, no row", async () => {
    const id = await item("refused");
    const before = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM item_reports").get()!.n;
    expect(await refusal(() => call(db, "item.report", { id, text: "x", attach: [file("no.png", new TextEncoder().encode("nope"))] }, agent))).toMatchObject({ code: "invalid" });
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM item_reports").get()!.n).toBe(before);
  });

  test("attaching to an item that links to a pull request warns that the file stays private", async () => {
    const id = await item("PR: tooltips", { key: "pr:app!12", link: "https://example.com/app/pull/12" });
    const r = (await call(db, "attach", { kind: "item", id, file: file("pr.png", png(2, 3)) }, agent)) as any;
    expect(r.attachment.warning).toContain("stay on this board");
    const plain = await item("local only");
    expect(((await call(db, "attach", { kind: "item", id: plain, file: file("pr.png", png(2, 3)) }, agent)) as any).attachment.warning).toBeUndefined();
    expect(((await call(db, "export", {}, OWNER)) as any).media_note).toContain("stay on this board");
  });
});

describe("trust: the chains catch a swap", () => {
  test("a file swapped on disk fails verify, by name", async () => {
    const id = await item("swap");
    const r = (await call(db, "attach", { kind: "item", id, file: file("orig.png", png(9, 9, [], 1)) }, agent)) as any;
    const p = `${mediaDir(db)}/${r.attachment.sha256}.png`, orig = readFileSync(p);
    writeFileSync(p, png(9, 9, [], 200)); // another image of the same size, same name
    const v = (await call(db, "media.verify", {}, agent)) as any;
    expect(v.ok).toBe(false);
    expect(v.bad).toEqual([{ sha256: r.attachment.sha256, why: expect.stringContaining("no longer matches its hash") }]);
    writeFileSync(p, orig);
    expect(((await call(db, "media.verify", {}, agent)) as any).ok).toBe(true);
  });

  test("the media ledger refuses edits, and a row rewritten underneath shows as a broken chain", async () => {
    expect(() => db.run("UPDATE media_ledger SET sha256 = 'x' WHERE id = 1")).toThrow("append-only");
    expect(() => db.run("DELETE FROM media_ledger WHERE id = 1")).toThrow("append-only");
    const copy = open(`${dir}/copy.db`);
    copy.exec(`ATTACH '${dir}/t.db' AS src; CREATE TABLE media_ledger AS SELECT * FROM src.media_ledger; CREATE TABLE media_meta AS SELECT * FROM src.media_meta; DETACH src;`);
    copy.run("UPDATE media_ledger SET sha256 = ? WHERE id = 1", ["0".repeat(64)]);
    expect(verify(copy).chain).toMatchObject({ ok: false, at: 1, why: expect.stringContaining("changed after it was written") });
    closeDb(copy);
  });

  test("decision rows written before media still verify: the hashes join the digest only when present", async () => {
    await call(db, "decide", { title: "No files", project: "demo", kind: "design", basis: "judgment", recommended: "one page", chosen: "one page" }, agent);
    expect(verify(db).decisions.ok).toBe(true);
  });
});

describe("removal and cleanup are the owner's", () => {
  test("rm is owner-only and leaves a tombstone row", async () => {
    const id = await item("rm me");
    const r = (await call(db, "attach", { kind: "item", id, file: file("rm.png", png(4, 9)) }, agent)) as any;
    expect(await refusal(() => call(db, "media.rm", { sha: r.attachment.sha256 }, agent))).toMatchObject({ code: "forbidden" });
    const out = (await call(db, "media.rm", { sha: r.attachment.sha256 }, OWNER)) as any;
    expect(db.query<{ action: string }, [number]>("SELECT action FROM media_ledger WHERE id = ?").get(out.ledger)!.action).toBe("rm");
    expect(await refusal(() => call(db, "media.show", { sha: r.attachment.sha256 }, agent))).toMatchObject({ code: "not_found" });
    expect(verify(db).ok).toBe(true);
  });

  test("a cleanup request lists only old files no open row links; the agent asks, the owner applies", async () => {
    const open1 = await item("still open"), closed = await item("closed");
    await call(db, "attach", { kind: "item", id: open1, file: file("o.png", png(11, 3)) }, agent);
    const c = (await call(db, "attach", { kind: "item", id: closed, file: file("c.png", png(12, 3)) }, agent)) as any;
    await call(db, "item.done", { id: closed, evidence: "done" }, OWNER);
    const later = Math.floor(Date.now() / 1000) + 40 * 86_400;
    const { requestClean, applyClean } = await import("../media");
    const req = requestClean(db, agent, 30, later) as any;
    const plan = db.query<{ plan: string }, [number]>("SELECT plan FROM resource_requests WHERE id = ?").get(req.request)!.plan;
    expect(plan).toContain(c.attachment.sha256);
    expect(await refusal(() => applyClean(db, agent, req.request, later))).toMatchObject({ code: "forbidden" });
    const done = applyClean(db, OWNER, req.request, later);
    expect(done.removed).toBeGreaterThan(0);
    expect(((await call(db, "cleanup", {}, OWNER)) as any).pending.some((p: any) => p.kind === "media")).toBe(false);
  });

  test("the permission classes: reads and asks go, rm and the apply are gated", () => {
    expect(classify("media list")?.kind).toBe("go");
    expect(classify("attach item 3 a.png")?.kind).toBe("go");
    expect(classify("media rm abc")?.kind).toBe("gate");
    expect(classify("media clean request")?.kind).toBe("go");
    expect(classify("media clean")?.kind).toBe("gate");
  });
});

describe("the capture helper", () => {
  test("refuses a remote URL for an agent, takes page names and paths, and allows the owner's explicit remote", async () => {
    expect(await refusal(() => shotUrl("https://example.com/x", agent))).toMatchObject({ code: "forbidden" });
    expect(await refusal(() => shotUrl("https://example.com/x", agent, true))).toMatchObject({ code: "forbidden" });
    expect(await refusal(() => shotUrl("file:///etc/passwd", OWNER))).toMatchObject({ code: "invalid" });
    expect(await shotUrl("http://localhost:5123/approvals", agent)).toBe("http://localhost:5123/approvals");
    expect(await shotUrl("approvals#ledger", agent)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/approvals#ledger$/);
    expect(await shotUrl("/item/12", agent)).toMatch(/\/item\/12$/);
    expect(await shotUrl("https://example.com/x", OWNER, true)).toBe("https://example.com/x");
  });
});

describe("the capture driver fails fast", () => {
  test("a browser that never answers: board shot gives up at its timeout, naming the stage", async () => {
    const { capture } = await import("../media");
    const fake = file("fake-browser.sh", new TextEncoder().encode("#!/bin/sh\nexec sleep 30\n"));
    require("node:fs").chmodSync(fake, 0o755);
    const was = process.env.CHAOS_BROWSER;
    process.env.CHAOS_BROWSER = fake; // cdp.ts reads it on first import
    const t0 = Date.now();
    const e = await refusal(() => capture("http://127.0.0.1:9/", { out: `${dir}/never.png`, timeoutS: 1 }));
    if (was === undefined) delete process.env.CHAOS_BROWSER; else process.env.CHAOS_BROWSER = was;
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(e).toMatchObject({ code: "conflict", message: expect.stringContaining("gave up after 1 s while starting the headless browser") });
    expect(e.fix).toContain("media.shot_timeout_s");
  });
});

describe("the routes", () => {
  test("/api/media lists the files; a file is served with its type, nosniff and same-origin only", async () => {
    const { handle } = await import("../media");
    const list = (await (await handle(db, new URL("http://x/api/media")))!.json()) as any;
    expect(list.chain.ok).toBe(true);
    const a = list.attachments[0];
    const ok = (await handle(db, new URL(`http://x${a.url}`), new Request(`http://x${a.url}`, { headers: { "sec-fetch-site": "same-origin" } })))!;
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe(a.mime);
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    const cross = (await handle(db, new URL(`http://x${a.url}`), new Request(`http://x${a.url}`, { headers: { "sec-fetch-site": "cross-site" } })))!;
    expect(cross.status).toBe(404);
    expect((await handle(db, new URL(`http://x/api/media/file/${"0".repeat(64)}.png`)))!.status).toBe(404);
  });
});
