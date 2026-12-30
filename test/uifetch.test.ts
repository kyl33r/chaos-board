// The page's requests (public/uifetch.js): a 403 is the server's refusal and is shown as such; only a board whose
// start time changed since the page loaded says "restarted, reload"; a stale token is renewed and the request sent once more.
import { expect, test } from "bun:test";
import "../public/uifetch.js";

const UiFetch = (globalThis as any).UiFetch as { create: (f: typeof fetch, token: string, o?: { bootChanged?: () => Promise<boolean> }) => { uiFetch: (u: string, i?: RequestInit) => Promise<Response & { gone?: boolean }>; start: () => Promise<unknown>; token: () => string } };

/** A fake board: its start time, its current token, and what /api/op answers. */
function board(o: { started: () => number; nonce: () => string; op: (token: string) => Response }) {
  const calls: string[] = [];
  const f = (async (u: string, init?: RequestInit) => {
    calls.push(u);
    if (u === "/api/health") return Response.json({ ok: true, started_at: o.started() });
    if (u === "/api/ui-nonce") return Response.json({ nonce: o.nonce() });
    return o.op(String((init?.headers as Record<string, string>)?.["x-chaos-ui"] ?? ""));
  }) as unknown as typeof fetch;
  return { f, calls };
}
const refused = () => Response.json({ error: "preview: read only (this board is a copy shown before a change lands)", code: "forbidden" }, { status: 403 });

test("a refused write (a read-only preview) is the server's answer, never the restart message", async () => {
  const b = board({ started: () => 100, nonce: () => "t1", op: refused });
  const p = UiFetch.create(b.f, "t1");
  await p.start();
  const r = await p.uiFetch("/api/op", { method: "POST" });
  expect(r.status).toBe(403);
  expect(r.gone).toBeUndefined();
  expect((await r.json()).error).toContain("preview: read only");
  expect(b.calls.filter((c) => c === "/api/op")).toHaveLength(1); // the token was current: nothing to retry
});

test("a stale token is renewed and the request goes through, with no message", async () => {
  const b = board({ started: () => 100, nonce: () => "t2", op: (t) => (t === "t2" ? Response.json({ ok: true }) : new Response("", { status: 403 })) });
  const p = UiFetch.create(b.f, "t1");
  await p.start();
  const r = await p.uiFetch("/api/op", { method: "POST" });
  expect(r.status).toBe(200);
  expect(r.gone).toBeUndefined();
  expect(p.token()).toBe("t2");
});

test("a real restart (the start time changed) that still refuses says reload; an unreachable health check doesn't", async () => {
  let started = 100;
  const b = board({ started: () => started, nonce: () => "t9", op: refused });
  const p = UiFetch.create(b.f, "t1");
  await p.start();
  started = 200;
  expect((await p.uiFetch("/api/op", { method: "POST" })).gone).toBe(true);
  const down = (async (u: string) => (u === "/api/health" ? Promise.reject(new Error("offline")) : refused())) as unknown as typeof fetch;
  const q = UiFetch.create(down, "t1");
  expect((await q.uiFetch("/api/op", { method: "POST" })).gone).toBeUndefined();
});

test("the page's own restart check is the one asked (app.js passes boardReachable's)", async () => {
  const b = board({ started: () => 100, nonce: () => "t1", op: refused });
  let asked = 0;
  const p = UiFetch.create(b.f, "t1", { bootChanged: async () => { asked++; return true; } } as any);
  expect((await p.uiFetch("/api/op", { method: "POST" })).gone).toBe(true);
  expect(asked).toBe(1);
  expect(b.calls.filter((c) => c === "/api/health")).toHaveLength(0); // no second health check of its own
});
