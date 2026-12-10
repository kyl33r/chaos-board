import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CLI, run, tempBoard } from "./helpers";
import { PRODUCT } from "../config";

const board = tempBoard();
const T = (id: string) => `${PRODUCT.toolPrefix}_${id}`;

/** A spawned `cli.ts mcp` with a request() that resolves on the reply carrying the same id. */
function server(pane: string) {
  const p = Bun.spawn(["bun", CLI, "mcp"], { env: { ...board.env, OM_PANE: pane }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const waiting = new Map<number, (m: any) => void>();
  const lines: any[] = [];
  (async () => {
    let buf = "";
    for await (const chunk of p.stdout) {
      buf += new TextDecoder().decode(chunk);
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        lines.push(m);
        waiting.get(m.id)?.(m);
      }
    }
  })();
  let next = 1;
  const send = (o: object) => p.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
  const request = (method: string, params?: object) => {
    const id = next++;
    const r = new Promise<any>((res) => waiting.set(id, res));
    send({ id, method, params });
    p.stdin.flush();
    return r;
  };
  return {
    lines,
    request,
    notify: (method: string) => send({ method }),
    toolCall: async (name: string, args: object) => {
      const m = await request("tools/call", { name, arguments: args });
      return { isError: !!m.result.isError, body: JSON.parse(m.result.content[0].text) };
    },
    close: () => (p.stdin.end(), p.exited),
  };
}

let s: ReturnType<typeof server>;
beforeAll(async () => {
  await run(board.env, ["table", "new", "Roadmap"]);
  s = server("pane:mcp-tester");
});
afterAll(async () => {
  await s.close();
  board.cleanup();
});

describe("MCP over stdio", () => {
  test("initialize names the server from PRODUCT; notifications get no reply; ping works", async () => {
    const init = await s.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    expect(init.result.serverInfo.name).toBe(PRODUCT.mcp);
    expect(init.result.capabilities.tools).toBeDefined();
    s.notify("notifications/initialized");
    expect((await s.request("ping")).result).toEqual({});
    expect(s.lines.filter((m) => m.id === undefined)).toHaveLength(0);
  });

  test("tools/list publishes registry commands with JSON Schemas", async () => {
    const { result } = await s.request("tools/list");
    const names = result.tools.map((t: any) => t.name);
    expect(names).toContain(T("focus"));
    expect(names).toContain(T("item_add"));
    expect(names.every((n: string) => n.startsWith(`${PRODUCT.toolPrefix}_`))).toBe(true);
    const add = result.tools.find((t: any) => t.name === T("item_add"));
    expect(add.inputSchema).toMatchObject({ type: "object", required: ["table", "title"] });
    expect(add.inputSchema.properties.reason.type).toBe("string");
    expect(add.description).not.toContain("\n");
  });

  test("tools/call writes as mcp:<pane> and returns small JSON", async () => {
    const r = await s.toolCall(T("item_add"), { table: "Roadmap", title: "From MCP", key: "mcp:test", reason: "filed my PR" });
    expect(r.isError).toBe(false);
    expect(r.body).toMatchObject({ created: true, item: { title: "From MCP", table: "Roadmap" } });
    const again = await s.toolCall(T("item_add"), { table: "Roadmap", title: "From MCP", key: "mcp:test" });
    expect(again.body).toMatchObject({ created: false, changed: [] });
    const h = await s.toolCall(T("history"), { id: r.body.item.id });
    expect(h.body.events.at(-1)).toMatchObject({ actor: "mcp:pane:mcp-tester", reason: "filed my PR" });
  });

  test("errors come back as isError with code, message and fix", async () => {
    const r = await s.toolCall(T("item_add"), { table: "Nope", title: "x" });
    expect(r.isError).toBe(true);
    expect(r.body.code).toBe("not_found");
    expect(r.body.fix).toBeTruthy();
    const bad = await s.toolCall(T("item_pin"), { id: "twelve" });
    expect(bad.body.code).toBe("invalid");
  });

  test("the needs-you hard rule holds over MCP", async () => {
    const r = await s.toolCall(T("item_add"), { table: "Roadmap", title: "Sign off", needs_you: true });
    const done = await s.toolCall(T("item_done"), { id: r.body.item.id, evidence: "done" });
    expect(done.isError).toBe(true);
    expect(done.body.code).toBe("forbidden");
  });

  test("unknown tools and methods are JSON-RPC errors", async () => {
    expect((await s.request("tools/call", { name: "nope", arguments: {} })).error.code).toBe(-32602);
    expect((await s.request("resources/frobnicate")).error.code).toBe(-32601);
  });
});

test("mcp --print shows the registration line without running it", async () => {
  const r = await run(board.env, ["mcp", "--print"]);
  expect(r.code).toBe(0);
  expect(r.stdout.trim()).toMatch(new RegExp(`^claude mcp add ${PRODUCT.mcp} -s user -- /\\S+ /\\S+/cli\\.ts mcp$`));
});
