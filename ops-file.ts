// Op files (docs/ops.md): one TOML file per operation, kept outside the repo (CHAOS_OPS_DIR, default
// <data dir>/ops). A file declares what the op runs, where, under which checks, and how it is verified and
// undone. This module only parses and validates: a file that could run a shell, take a free-form argument,
// or write without a verify and an undo is refused here, before anything can run it.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { BoardError } from "./store";

export const CLASSES = ["read", "reversible-write", "spend", "destructive", "merge", "release", "publish"] as const;
export type OpClass = (typeof CLASSES)[number];
/** Classes no grant can cover: the op prepares and prints the owner's line (R9). */
export const OWNER_LINE: readonly OpClass[] = ["destructive", "merge", "release", "publish"];
/** Owner-line classes that may apply under an owner approval for the exact action (`approves`, owner-approvals.ts). Never publish. */
export const APPROVABLE: readonly OpClass[] = ["merge", "release"];
export type Approval = "free" | "grant" | "owner-line";
export const approvalOf = (c: OpClass): Approval => (c === "read" ? "free" : OWNER_LINE.includes(c) ? "owner-line" : "grant");

export const CHECKS = {
  "load-below": { args: 1, help: "load-below <number>: the 1-minute load average is under it" },
  "free-disk-above": { args: 2, help: "free-disk-above <size like 45GiB> <path>: free space on that path's volume" },
  "git-clean": { args: 1, help: "git-clean <dir>: no uncommitted changes" },
  "git-at": { args: 2, help: "git-at <dir> <tag or commit>: HEAD is exactly that tag, or starts with that commit" },
  "git-remote-tag": { args: 2, help: "git-remote-tag <dir> <tag>: the tag exists on origin" },
  "no-fleetq-job": { args: 1, help: "no-fleetq-job <label>: no queued or running fleetq job has that label (or a label starting with it)" },
  "no-process": { args: 1, help: "no-process <pattern>: pgrep -f finds nothing" },
  "path-exists": { args: 1, help: "path-exists <path>" },
  "host-reachable": { args: 0, help: "host-reachable: the machine answers" },
  "git-files-unchanged": { args: 3, help: "git-files-unchanged <dir> <ref> <path,path…>: those files are the same at HEAD and at ref (and ref exists)" },
  "gh-account-is": { args: 1, help: "gh-account-is <login>: gh's active account (read with gh api user, never a token)" },
} as const;
export type CheckKind = keyof typeof CHECKS;

export interface Check { kind: CheckKind; args: string[]; message: string }
export interface Slot { pattern: RegExp; help: string }
export interface Step { argv: string[] }
export interface Op {
  name: string; purpose: string; class: OpClass; approval: Approval;
  machines: string[]; timeout_s: number;
  fleetq: { label: string; pane: string | null } | null;
  args: Record<string, Slot>;
  pre: Check[];
  dry_run: Step | null;
  /** Write classes: apply, its verify, and the undo. `record` runs before apply; its output is `{recorded}`. */
  apply: (Step & { record: string[] | null }) | null;
  verify: (Step & { expect: string }) | null;
  rollback: Step | { none: string } | null;
  /** Owner-line classes: the step that prepares, and the pattern that finds the owner's line in its output. */
  /** The owner's line: found in the prepare output (`line`, a pattern) or fixed text (`print`, with the slots filled). */
  prepare: (Step & ({ line: RegExp; print?: undefined } | { print: string; line?: undefined })) | null;
  /** Merge and release ops: the exact action an owner approval must name, with the slots filled ("merge {ref} at {sha}").
   *  With it, the op applies when the calling pane holds that approval, and consumes it; without one it prepares (or refuses). */
  approves: string | null;
  spend: { cap_usd: number; estimate_usd: number; log: string } | null;
  path: string; digest: string; scripts: string[];
}

const NAME = /^[a-z][a-z0-9-]{1,40}$/;
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "eval", "env", "xargs", "nohup", "sudo", "doas", "su"]);
const PLACEHOLDER = /\{([a-z_][a-z0-9_]*)\}/g;

const bad = (path: string, why: string) => new BoardError(`${basename(path)}: ${why}`, "invalid", "docs/ops.md lists every field");
const str = (path: string, v: unknown, field: string, optional = false): string => {
  if (v === undefined && optional) return "";
  if (typeof v !== "string" || !v.trim()) throw bad(path, `${field} must be a non-empty string`);
  return v.trim();
};

export function parseDuration(s: string): number {
  const m = /^(\d+)\s*(s|m|h)$/.exec(s.trim());
  if (!m) throw new Error(`a duration is like 90s, 10m or 2h; got "${s}"`);
  return Number(m[1]) * (m[2] === "h" ? 3600 : m[2] === "m" ? 60 : 1);
}

/** An argv as written: a list of strings, its program not a shell, no `-c` program text, placeholders known. */
function argv(path: string, v: unknown, field: string, known: Set<string>, opts: { absolute?: boolean } = {}): string[] {
  if (!Array.isArray(v) || !v.length || v.some((x) => typeof x !== "string" || !x)) throw bad(path, `${field} must be a list of non-empty strings (an argv, not a command line)`);
  const a = v as string[];
  const prog = basename(a[0]);
  if (SHELLS.has(prog)) throw bad(path, `${field} runs ${prog}: an op runs one program with fixed arguments, never a shell`);
  if (/^(python|python3|node|bun|perl|ruby|osascript)$/.test(prog) && a.some((x) => x === "-c" || x === "-e" || x === "--eval")) throw bad(path, `${field} passes program text to ${prog}: put it in a script in the ops folder`);
  for (const x of a) for (const m of x.matchAll(PLACEHOLDER)) if (!known.has(m[1])) throw bad(path, `${field} uses {${m[1]}}, which isn't an argument slot${m[1] === "recorded" ? " (only rollback and verify can use {recorded})" : ""}`);
  if (opts.absolute && a.some((x) => x.startsWith("~"))) throw bad(path, `${field} uses ~, which fleetq doesn't expand: write the absolute path`);
  return a;
}

/** Parse and validate one op file. Throws a BoardError naming the file and the first problem. */
export function parseOp(path: string, text = readFileSync(path, "utf8")): Op {
  let t: any;
  try { t = Bun.TOML.parse(text); } catch (e) { throw bad(path, `not valid TOML: ${(e as Error).message}`); }
  const name = str(path, t.name, "name");
  if (!NAME.test(name)) throw bad(path, "name is 2 to 41 lowercase letters, digits and dashes");
  if (basename(path) !== `${name}.op.toml`) throw bad(path, `the file must be named ${name}.op.toml`);
  const purpose = str(path, t.purpose, "purpose");
  if (!CLASSES.includes(t.class)) throw bad(path, `class must be one of ${CLASSES.join(", ")}`);
  const cls = t.class as OpClass, approval = approvalOf(cls);
  if (t.approval !== undefined && t.approval !== approval) throw bad(path, `class ${cls} has approval "${approval}", not "${t.approval}"`);
  if (!Array.isArray(t.machines) || !t.machines.length || t.machines.some((m: unknown) => typeof m !== "string" || !/^[\w.-]+$/.test(m as string))) throw bad(path, "machines must list at least one machine name");
  let timeout_s: number;
  try { timeout_s = parseDuration(str(path, t.timeout, "timeout")); } catch (e) { throw bad(path, (e as Error).message); }
  if (timeout_s < 1 || timeout_s > 6 * 3600) throw bad(path, "timeout must be between 1s and 6h");
  let fleetq: Op["fleetq"] = null;
  if (t.fleetq !== undefined) {
    if (typeof t.fleetq !== "object") throw bad(path, "fleetq is a table: { label = \"macos\", pane = \"master\" }");
    fleetq = { label: str(path, t.fleetq.label, "fleetq.label"), pane: str(path, t.fleetq.pane, "fleetq.pane", true) || null };
  }

  const args: Record<string, Slot> = {};
  for (const [k, v] of Object.entries((t.args ?? {}) as Record<string, any>)) {
    if (!/^[a-z_][a-z0-9_]*$/.test(k) || k === "recorded" || k === "prepared") throw bad(path, `argument slot "${k}" has a reserved or invalid name`);
    if (typeof v?.pattern !== "string" || !v.pattern.startsWith("^") || !v.pattern.endsWith("$")) throw bad(path, `args.${k}.pattern must be anchored, from ^ to $`);
    let re: RegExp;
    try { re = new RegExp(v.pattern); } catch { throw bad(path, `args.${k}.pattern isn't a valid pattern`); }
    if (re.test("") || re.test("a b") || re.test("a;b") || re.test("$(x)")) throw bad(path, `args.${k}.pattern is too wide: it accepts an empty value, a space, ; or $(`);
    args[k] = { pattern: re, help: str(path, v.help, `args.${k}.help`) };
  }
  const known = new Set(Object.keys(args));
  const withRecorded = new Set([...known, "recorded"]);
  const abs = !!fleetq;

  const pre: Check[] = ((t.pre ?? []) as any[]).map((c, i) => {
    if (!Array.isArray(c?.check) || !c.check.length) throw bad(path, `pre[${i}].check must be a list: ["load-below", "6"]`);
    const [kind, ...rest] = c.check as string[];
    const spec = (CHECKS as Record<string, { args: number }>)[kind];
    if (!spec) throw bad(path, `pre[${i}] check "${kind}" isn't a built-in check (${Object.keys(CHECKS).join(", ")}); a new kind goes into the board with a test`);
    if (rest.length !== spec.args) throw bad(path, `pre[${i}] ${kind} takes ${spec.args} argument${spec.args === 1 ? "" : "s"}`);
    for (const x of rest) for (const m of String(x).matchAll(PLACEHOLDER)) if (!known.has(m[1])) throw bad(path, `pre[${i}] uses {${m[1]}}, which isn't an argument slot`);
    return { kind: kind as CheckKind, args: rest.map(String), message: str(path, c.message, `pre[${i}].message`) };
  });

  const step = (v: any, field: string, k = known): Step | null => (v === undefined ? null : { argv: argv(path, v?.argv, `${field}.argv`, k, { absolute: abs }) });
  const dry_run = step(t.dry_run, "dry_run");
  let apply: Op["apply"] = null, verify: Op["verify"] = null, rollback: Op["rollback"] = null, prepare: Op["prepare"] = null, spend: Op["spend"] = null;

  let approves: string | null = null;
  const writeSteps = () => {
    const record = t.apply.record === undefined ? null : argv(path, t.apply.record, "apply.record", known, { absolute: abs });
    apply = { ...step(t.apply, "apply")!, record };
    const vk = record ? withRecorded : known;
    if (!t.verify) throw bad(path, `a ${cls} op needs a [verify] step with the output it expects`);
    verify = { ...step(t.verify, "verify", vk)!, expect: str(path, t.verify.expect, "verify.expect") };
    if (t.rollback === undefined) throw bad(path, `a ${cls} op needs a [rollback] step, or rollback = "none: <why nothing needs undoing>"`);
    if (typeof t.rollback === "string") {
      if (!/^none: \S/.test(t.rollback)) throw bad(path, 'rollback as text must read "none: <why nothing needs undoing>"');
      rollback = { none: t.rollback.slice(6).trim() };
    } else rollback = step(t.rollback, "rollback", vk);
  };

  if (t.approves !== undefined) {
    if (!APPROVABLE.includes(cls)) throw bad(path, `approves is only for ${APPROVABLE.join(" and ")} ops; a ${cls} op never applies under an approval`);
    approves = str(path, t.approves, "approves");
    for (const m of approves.matchAll(PLACEHOLDER)) if (!known.has(m[1])) throw bad(path, `approves uses {${m[1]}}, which isn't an argument slot`);
    if (!t.apply) throw bad(path, `a ${cls} op with approves needs the [apply] step it runs once approved`);
    writeSteps();
  }
  if (approval === "owner-line") {
    if (t.apply !== undefined && !approves) throw bad(path, `a ${cls} op never applies anything itself: it has a [prepare] step and prints the owner's line (merge and release ops may apply under an owner approval: approves = "…")`);
    if (!t.prepare && !approves) throw bad(path, `a ${cls} op needs a [prepare] step and its line pattern`);
    const p = t.prepare ? step(t.prepare, "prepare")! : null;
    if (p) {
    if ((t.prepare.line === undefined) === (t.prepare.print === undefined)) throw bad(path, "[prepare] takes line (a pattern that finds the owner's line in its output) or print (the owner's line as text), one of them");
    if (t.prepare.print !== undefined) {
      const print = str(path, t.prepare.print, "prepare.print");
      for (const m of print.matchAll(PLACEHOLDER)) if (!known.has(m[1])) throw bad(path, `prepare.print uses {${m[1]}}, which isn't an argument slot`);
      prepare = { ...p, print };
    } else {
      let line: RegExp;
      try { line = new RegExp(str(path, t.prepare.line, "prepare.line")); } catch { throw bad(path, "prepare.line isn't a valid pattern"); }
      prepare = { ...p, line };
    }
    }
  } else if (approval === "grant") {
    if (!t.apply) throw bad(path, `a ${cls} op needs an [apply] step`);
    if (t.prepare !== undefined) throw bad(path, "[prepare] is only for destructive, merge, release and publish ops");
    writeSteps();
    if (cls === "spend") {
      const cap = Number(t.cap_usd), est = Number(t.estimate_usd);
      if (!(cap > 0) || !(est >= 0) || est > cap) throw bad(path, "a spend op needs cap_usd above 0 and estimate_usd from 0 to the cap");
      spend = { cap_usd: cap, estimate_usd: est, log: str(path, t.spend_log, "spend_log") };
    }
  } else {
    if (t.apply !== undefined || t.prepare !== undefined || t.rollback !== undefined) throw bad(path, "a read op only checks and reports: give it a [dry_run] step, no apply, prepare or rollback");
    if (!dry_run) throw bad(path, "a read op needs a [dry_run] step: the read it runs");
  }
  if (cls !== "spend" && (t.cap_usd !== undefined || t.spend_log !== undefined)) throw bad(path, "cap_usd and spend_log are only for spend ops");

  const steps = [dry_run, apply, (apply as Op["apply"])?.record ? { argv: (apply as Op["apply"])!.record! } : null, verify, rollback && "argv" in rollback ? rollback : null, prepare].filter(Boolean) as Step[];
  const dir = dirname(resolve(path));
  const scripts = [...new Set(steps.map((s) => s.argv[0]).filter((p) => !isAbsolute(p) && p.includes("/") || p.startsWith("./")))].map((p) => resolve(dir, p));
  for (const s of scripts) if (!s.startsWith(dir + "/")) throw bad(path, `script ${s} is outside the ops folder`);
  for (const s of scripts) if (!existsSync(s)) throw bad(path, `script ${s} doesn't exist`);
  const h = createHash("sha256").update(text);
  for (const s of scripts) h.update(`\0${s}\0`).update(readFileSync(s));
  return { name, purpose, class: cls, approval, machines: t.machines, timeout_s, fleetq, args, pre, dry_run, apply, verify, rollback, prepare, approves, spend, path, digest: h.digest("hex"), scripts };
}

/** Every op file in the folder: the valid ones, and the refused ones with why (a list shows both). */
export function loadOps(dir: string): { ops: Op[]; refused: { file: string; why: string }[] } {
  const ops: Op[] = [], refused: { file: string; why: string }[] = [];
  if (!existsSync(dir)) return { ops, refused };
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".op.toml")).sort()) {
    try { ops.push(parseOp(join(dir, f))); } catch (e) { refused.push({ file: f, why: (e as Error).message }); }
  }
  return { ops, refused };
}

/** The values for each slot, checked against its pattern. Unknown or missing arguments refuse. */
export function bindArgs(op: Op, given: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(given)) if (!op.args[k]) throw new BoardError(`${op.name} has no argument --${k}`, "invalid", `${op.name} takes ${Object.keys(op.args).map((a) => `--${a}`).join(" ") || "no arguments"}`);
  for (const [k, s] of Object.entries(op.args)) {
    const v = given[k];
    if (v === undefined || v === true) throw new BoardError(`${op.name} needs --${k} (${s.help})`, "invalid", `chaos ops describe ${op.name}`);
    if (!s.pattern.test(String(v))) throw new BoardError(`--${k} "${String(v)}" doesn't match ${s.pattern.source} (${s.help})`, "invalid", `chaos ops describe ${op.name}`);
    out[k] = String(v);
  }
  return out;
}

export const fill = (a: string[], vals: Record<string, string>) => a.map((x) => x.replace(PLACEHOLDER, (_, k) => vals[k] ?? `{${k}}`));

/**
 * A standing capability (docs/ops.md): a read-only record, kept in the ops folder as <name>.cap.toml, of
 * something the owner has set up for agents outside the board, such as a push that goes through an ssh key
 * bound to one account. It tells agents what they may use and how; it grants nothing. What enforces it
 * is elsewhere: the owner's Claude Code rules, a hook, a key.
 */
export interface Capability { name: string; summary: string; how: string; use: string[]; requires: string[]; never: string[]; owner_rules: string[]; owner_only: string[]; granted_by: string; granted_at: string; recorded_by: string; path: string }
export function parseCapability(path: string, text = readFileSync(path, "utf8")): Capability {
  let t: any;
  try { t = Bun.TOML.parse(text); } catch (e) { throw bad(path, `not valid TOML: ${(e as Error).message}`); }
  const name = str(path, t.name, "name");
  if (!NAME.test(name)) throw bad(path, "name is 2 to 41 lowercase letters, digits and dashes");
  if (basename(path) !== `${name}.cap.toml`) throw bad(path, `the file must be named ${name}.cap.toml`);
  const list = (v: unknown, field: string, need = false): string[] => {
    if (v === undefined && !need) return [];
    if (!Array.isArray(v) || (need && !v.length) || v.some((x) => typeof x !== "string" || !x.trim())) throw bad(path, `${field} must be a list of strings${need ? " (at least one)" : ""}`);
    return (v as string[]).map((x) => x.trim());
  };
  const granted_at = str(path, t.granted_at, "granted_at");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(granted_at)) throw bad(path, "granted_at is a date like 2026-12-24");
  return { name, summary: str(path, t.summary, "summary"), how: str(path, t.how, "how"), use: list(t.use, "use", true), requires: list(t.requires, "requires"),
    never: list(t.never, "never"), owner_rules: list(t.owner_rules, "owner_rules"), owner_only: list(t.owner_only, "owner_only"),
    granted_by: str(path, t.granted_by, "granted_by"), granted_at, recorded_by: str(path, t.recorded_by, "recorded_by"), path };
}
export function loadCapabilities(dir: string): { caps: Capability[]; refused: { file: string; why: string }[] } {
  const caps: Capability[] = [], refused: { file: string; why: string }[] = [];
  if (!existsSync(dir)) return { caps, refused };
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".cap.toml")).sort()) {
    try { caps.push(parseCapability(join(dir, f))); } catch (e) { refused.push({ file: f, why: (e as Error).message }); }
  }
  return { caps, refused };
}
export function capabilityLines(c: Capability): string[] {
  return [
    `${c.name}: ${c.summary}`,
    `  how       ${c.how}`,
    ...c.use.map((u) => `  use       ${u}`),
    ...c.requires.map((u) => `  requires  ${u}`),
    ...c.never.map((u) => `  never     ${u}`),
    ...c.owner_only.map((u) => `  owner     ${u}`),
    ...c.owner_rules.map((u) => `  rule      ${u}  (the owner adds it; a record grants nothing)`),
    `  granted   by ${c.granted_by} on ${c.granted_at} · recorded by ${c.recorded_by}`,
  ];
}
