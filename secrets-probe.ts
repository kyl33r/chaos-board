// Secrets page status probes. They learn whether a credential exists or is logged in, never its value:
// - keychain: `security find-generic-password -s <service> [<keychain>]`, exit code only (output discarded);
// - gh / glab: `gh auth status`, `glab auth status`, parsed for account names and logged-in state, then dropped;
// - ssh-agent: `ssh-add -l`, parsed for key comments;
// - path: existsSync (the file is never opened).
// Only these commands run. Nothing here reads a file.
import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { BoardError } from "./store";

export type CheckSpec =
  | { type: "keychain"; service: string; keychain?: string }
  | { type: "gh" | "glab"; account: string }
  | { type: "ssh-agent"; comment: string }
  | { type: "path"; path: string };

export interface ProbeResult {
  /** true: present / logged in; false: missing or logged out; null: couldn't tell. */
  ok: boolean | null;
  detail: string;
}

export type Runner = (argv: string[], want: "code" | "text") => Promise<{ code: number; text: string }>;

export const CHECK_FORMS = "keychain:<service>[@<keychain>] | gh:<account> | glab:<account> | ssh-agent:<key comment> | path:<path>";

// Anything passed to a command must not start with "-", so it can never become a flag.
const ARG = /^[A-Za-z0-9_~.\/][\w.~\/@+ -]*$/;
const ACCOUNT = /^[A-Za-z0-9][\w.-]*$/;

function bad(spec: string, why: string): never {
  throw new BoardError(`check "${spec}" is not a valid check spec: ${why}`, "invalid", `use one of ${CHECK_FORMS}, or leave it empty`);
}

/** Parse a stored check spec. Empty or "none" means no check. */
export function parseCheck(spec: string | null | undefined): CheckSpec | null {
  const s = (spec ?? "").trim();
  if (!s || s === "none") return null;
  const at = s.indexOf(":");
  if (at < 0) bad(s, "missing a type");
  const type = s.slice(0, at);
  const arg = s.slice(at + 1).trim();
  if (!arg) bad(s, "missing the part after the colon");
  if (type === "keychain") {
    const cut = arg.lastIndexOf("@");
    const service = cut > 0 ? arg.slice(0, cut) : arg;
    const keychain = cut > 0 ? arg.slice(cut + 1) : undefined;
    if (!ARG.test(service) || (keychain !== undefined && !ARG.test(keychain))) bad(s, "service and keychain must not start with - and may hold only letters, digits and . _ ~ / @ + - space");
    return { type, service, keychain };
  }
  if (type === "gh" || type === "glab") {
    if (!ACCOUNT.test(arg)) bad(s, "account names hold only letters, digits, . _ -");
    return { type, account: arg };
  }
  if (type === "ssh-agent") return { type, comment: arg };
  if (type === "path") {
    if (!/^[~\/]/.test(arg)) bad(s, "paths start with / or ~");
    return { type, path: arg };
  }
  return bad(s, `unknown type "${type}"`);
}

/** The exact command a spec runs, or null for a path (existsSync, no command). */
export function probeArgv(spec: CheckSpec): string[] | null {
  if (spec.type === "keychain") return ["security", "find-generic-password", "-s", spec.service, ...(spec.keychain ? [expand(spec.keychain)] : [])];
  if (spec.type === "gh") return ["gh", "auth", "status"];
  if (spec.type === "glab") return ["glab", "auth", "status"];
  if (spec.type === "ssh-agent") return ["ssh-add", "-l"];
  return null;
}

const expand = (p: string) => p.replace(/^~(?=\/|$)/, homedir());

/** Machine names that mean "this machine": the only place probes run. */
export function localNames(): string[] {
  const { CONFIG } = require("./config") as typeof import("./config");
  const extra = (CONFIG as any).localNames as string[] | undefined;
  return [...new Set([hostname().split(".")[0].toLowerCase(), ...(extra ?? []).map((n) => n.toLowerCase())])];
}
export const isLocal = (machine: string) => localNames().includes((machine ?? "").trim().toLowerCase());

/** `gh auth status` / `glab auth status` → account → logged in, active. Account names only. */
export function parseAuthStatus(text: string): Map<string, { ok: boolean; active: boolean }> {
  const out = new Map<string, { ok: boolean; active: boolean }>();
  let last: string | null = null;
  for (const l of text.split("\n")) {
    const good = /Logged in to \S+ (?:account|as) ([\w.-]+)/.exec(l);
    const fail = /Failed to log in to \S+ (?:account|as) ([\w.-]+)/i.exec(l);
    if (good || fail) {
      last = (good ?? fail)![1];
      out.set(last, { ok: !!good, active: false });
    } else if (last && /Active account:\s*true/i.test(l)) out.get(last)!.active = true;
  }
  return out;
}

/** `ssh-add -l` → key comments ("256 SHA256:… comment (ED25519)"). */
export function parseAgentKeys(text: string): string[] {
  return text.split("\n").map((l) => /^\d+\s+\S+\s+(.*?)\s*(\([A-Z0-9-]+\))?$/.exec(l.trim())?.[1] ?? "").filter(Boolean);
}

export const spawnRunner: Runner = async (argv, want) => {
  try {
    const p = Bun.spawn(argv, { stdin: "ignore", stdout: want === "text" ? "pipe" : "ignore", stderr: want === "text" ? "pipe" : "ignore" });
    const t = setTimeout(() => p.kill(), 8000);
    const text = want === "text" ? (await Promise.all([new Response(p.stdout as ReadableStream).text(), new Response(p.stderr as ReadableStream).text()])).join("\n") : "";
    const code = await p.exited;
    clearTimeout(t);
    return { code, text };
  } catch {
    return { code: 127, text: "" }; // not installed
  }
};

/** Run one probe. `memo` shares one gh/glab/ssh-add run across a batch. */
export async function probe(spec: CheckSpec, run: Runner = spawnRunner, memo = new Map<string, Promise<{ code: number; text: string }>>()): Promise<ProbeResult> {
  if (spec.type === "path") return existsSync(expand(spec.path)) ? { ok: true, detail: "path exists" } : { ok: false, detail: "path not found" };
  const argv = probeArgv(spec)!;
  if (spec.type === "keychain") {
    const { code } = await run(argv, "code");
    if (code === 0) return { ok: true, detail: "keychain item exists" };
    if (code === 127) return { ok: null, detail: "security not available" };
    if (code === 44) return { ok: false, detail: "keychain item not found" };
    return { ok: null, detail: `security exited ${code} (keychain locked or missing?)` };
  }
  const key = argv.join(" ");
  if (!memo.has(key)) memo.set(key, run(argv, "text"));
  const { code, text } = await memo.get(key)!;
  if (code === 127) return { ok: null, detail: `${argv[0]} not installed` };
  if (spec.type === "ssh-agent") {
    if (code === 2) return { ok: null, detail: "no ssh-agent running" };
    return parseAgentKeys(text).some((c) => c.includes(spec.comment)) ? { ok: true, detail: "key loaded in ssh-agent" } : { ok: false, detail: "key not loaded in ssh-agent" };
  }
  const acct = parseAuthStatus(text).get(spec.account);
  if (!acct) return { ok: false, detail: `${spec.type}: ${spec.account} not logged in` };
  return acct.ok
    ? { ok: true, detail: `${spec.type}: logged in as ${spec.account}${acct.active ? " (active)" : ""}` }
    : { ok: false, detail: `${spec.type}: ${spec.account} login failed (token invalid?)` };
}
