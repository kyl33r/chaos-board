// MCP server over stdio: newline-delimited JSON-RPC 2.0, no dependencies. Every registry command
// with a `tool` id becomes a tool; calls go through api.call() like the CLI and the web UI.
import type { Database } from "bun:sqlite";
import { COMMANDS, BY_TOOL, actorFor, call, errorOut, inputSchema, toolName } from "./api";
import { withPaneFile } from "./agent-tokens";
import { PRODUCT } from "./config";
import { BoardError, type Ctx } from "./store";

const PROTOCOL = "2025-06-18";
const VERSION = "1.0.0";

/** The registration line for Claude Code (user scope), printed for the human to run. */
export function registerCommand() {
  const bun = Bun.which("bun") ?? process.execPath; // the PATH shim survives bun upgrades
  return `claude mcp add ${PRODUCT.mcp} -s user -- ${bun} ${import.meta.dir}/cli.ts mcp`;
}

export function tools() {
  return COMMANDS.filter((c) => c.tool).map((c) => ({
    name: toolName(c)!,
    description: c.summary + (c.write ? " Write: pass reason." : ""),
    inputSchema: inputSchema(c),
  }));
}

type Msg = { jsonrpc?: string; id?: number | string | null; method?: string; params?: any };

export async function handle(db: Database, m: Msg, actor: () => Promise<Ctx>): Promise<object | null> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: m.id ?? null, error: { code, message } });
  if (typeof m !== "object" || m === null || typeof m.method !== "string") return fail(-32600, "invalid request");
  const isNotification = m.id === undefined;
  switch (m.method) {
    case "initialize":
      return reply({
        protocolVersion: typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: PRODUCT.mcp, title: PRODUCT.name, version: VERSION },
        instructions: `${PRODUCT.name}: ranked tables of work items. Start with ${PRODUCT.toolPrefix}_focus or ${PRODUCT.toolPrefix}_search; every write takes a reason.`,
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: tools() });
    case "tools/call": {
      const c = BY_TOOL.get(m.params?.name);
      if (!c) return fail(-32602, `unknown tool ${JSON.stringify(m.params?.name)}; see tools/list`);
      try {
        const out = await call(db, c.name, m.params?.arguments ?? {}, await actor());
        return reply({ content: [{ type: "text", text: JSON.stringify(out ?? {}) }] });
      } catch (e) {
        return reply({ content: [{ type: "text", text: JSON.stringify(errorOut(e).error) }], isError: true });
      }
    }
    default:
      if (isNotification) return null; // notifications/initialized, notifications/cancelled, …
      return fail(-32601, `method not found: ${m.method}`);
  }
}

export async function serveStdio(db: Database) {
  let ctx: Promise<Ctx> | null = null;
  // Resolved once per session; a pane without a token picks up its token file (chaos token mint --file) on any later call.
  const actor = async () => withPaneFile(db, await (ctx ??= actorFor(db, "mcp")));
  const write = (o: object) => process.stdout.write(JSON.stringify(o) + "\n");
  if (process.stdin.isTTY) console.error(`${PRODUCT.cli} mcp: speaks JSON-RPC on stdin/stdout. Register it with:\n  ${registerCommand()}`);
  const decoder = new TextDecoder();
  let buf = "";
  let queue = Promise.resolve();
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      // Answer in order; a slow call (cmux) does not reorder replies.
      queue = queue.then(async () => {
        let m: Msg;
        try {
          m = JSON.parse(line);
        } catch {
          return write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        }
        const out = await handle(db, m, actor).catch((e) =>
          ({ jsonrpc: "2.0", id: m.id ?? null, error: { code: -32603, message: e instanceof BoardError ? e.message : String(e) } }));
        if (out) write(out);
      });
    }
  }
  await queue;
}
