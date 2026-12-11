#!/usr/bin/env bun
// Claude Code PreToolUse hook (docs/secret-guardrails.md): blocks and logs a tool call that would read a
// central secret directly: one of this machine's pushed env files (secret_targets), or the board's
// Keychain service through `security`. Everything else passes. Exit 2 blocks (the reason goes to the
// agent on stderr); exit 0 lets it run. It never reads a secret itself.
// Install: see docs/secret-guardrails.md (the owner adds it to their Claude settings).
import { homedir } from "node:os";
import { resolve } from "node:path";
import { open } from "../../store";
import { deps, ensure } from "../../central";
import { logUse } from "../../secret-guard";

const input = JSON.parse((await new Response(Bun.stdin.stream()).text()) || "{}") as { tool_name?: string; tool_input?: Record<string, unknown>; session_id?: string };
const tool = input.tool_name ?? "";
const ti = input.tool_input ?? {};
const home = process.env.HOME || homedir();
const host = process.env.CHAOS_HOOK_HOST || deps.here()[0] || "";

let db;
try { db = open(); } catch { process.exit(0); } // no board here: nothing is managed
ensure(db);
const hosts = [host, ...deps.here()];
const files = db.query<{ name: string; path: string }, []>(`SELECT name, path FROM secret_targets WHERE host IN (${hosts.map(() => "?").join(", ")})`).all(...(hosts as []))
  .map((t) => ({ name: t.name, rel: t.path, abs: t.path.startsWith("~/") ? `${home}/${t.path.slice(2)}` : t.path }));

const norm = (s: string) => s.replace(/\$\{HOME\}|\$HOME/g, home).replace(/(^|[\s'"=:(])~\//g, `$1${home}/`);
let hit: { names: string[]; why: string } | null = null;

if (tool === "Bash") {
  const cmd = String(ti.command ?? "");
  const c = norm(cmd);
  const f = files.filter((x) => c.includes(x.abs));
  if (f.length) hit = { names: f.map((x) => x.name), why: `reads ${f.map((x) => x.rel).join(", ")}, a managed secret file` };
  else if (/\bsecurity\b/.test(cmd) && /chaos-secrets/.test(cmd) && /(find-generic-password|dump-keychain|\s-w\b|\s-g\b)/.test(cmd))
    hit = { names: [/-a\s+(\S+)/.exec(cmd)?.[1] ?? "?"], why: "reads the board's Keychain service directly" };
} else {
  const p = String(ti.file_path ?? ti.path ?? ti.notebook_path ?? "");
  if (p) {
    const abs = resolve(norm(p));
    // Read/Edit/Write on the file itself; Grep on it or on a folder holding it (it prints matching lines).
    const f = files.filter((x) => abs === x.abs || (tool === "Grep" && x.abs.startsWith(`${abs.replace(/\/$/, "")}/`)));
    if (f.length) hit = { names: f.map((x) => x.name), why: `${tool} on ${f.map((x) => x.rel).join(", ")}, a managed secret file` };
  }
}

if (!hit) process.exit(0);
logUse(db, { actor: "hook", session: input.session_id ?? null, pane: process.env.OM_PANE ?? "", host, names: hit.names, command: `${tool}: ${tool === "Bash" ? String(ti.command ?? "").slice(0, 300) : String(ti.file_path ?? ti.path ?? "")}`, decision: "blocked", why: hit.why });
console.error(`Blocked by the board's secret guard: this ${hit.why}. Agents don't read secrets; run the allowed command with it instead: board secrets run ${hit.names[0]} -- <command> (the owner allows commands with board secrets allow).`);
process.exit(2);
