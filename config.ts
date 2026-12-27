/** The product name in one place (UI title, help, MCP server name); the CLI binary and package name follow it. */
export const PRODUCT = {
  name: "Chaos Board",
  tagline: "Un-chaos all the chaos that is agents in the era of agents",
  cli: "chaos", // `board` stays as an alias binary for now
  mcp: "chaos-board", // MCP server name
  toolPrefix: "chaos", // MCP tools: chaos_search, chaos_item_add, …
  envPrefix: "CHAOS", // CHAOS_* env vars; FOCUS_* still read as a fallback during the move
} as const;

/** CHAOS_<name>, falling back to the old FOCUS_<name> (and BOARD_DB for the db). */
export const env = (name: string): string | undefined =>
  process.env[`${PRODUCT.envPrefix}_${name}`] ?? process.env[`FOCUS_${name}`] ?? (name === "DB" ? process.env.BOARD_DB : undefined);

// Everything else is state in the database: `settings` (settings.ts). CONFIG below is a live view of
// those settings for the open database, with the field names the modules use.
import type { Database } from "bun:sqlite";
import { DEFAULTS } from "./defaults";

const expand = (p: string) => p.replace(/^~(?=\/|$)/, process.env.HOME ?? "");

/** The database file: the one thing that can't live in the database. */
export const DB_PATH = expand(env("DB") ?? DEFAULTS.db);

/** A legacy JSON config file to migrate once (CHAOS_CONFIG / FOCUS_CONFIG, else the old default paths). */
export const LEGACY_CONFIG = env("CONFIG") ?? DEFAULTS.legacyConfig.find((f) => require("node:fs").existsSync(f));

let current: Database | null = null;
/** store.open() registers the database it opened; settings are read from it. */
export function useDatabase(db: Database | null) { current = db; }
/** The database this process opened last (null before any open). */
export const currentDb = () => current;

const KEYS = {
  dataDir: "data.dir", trackerFile: "data.tracker_file", docDirs: "data.doc_dirs", statusFile: "data.status_file",
  statusLines: "data.status_lines", autocompactLog: "data.autocompact_log", repoAliases: "import.repo_aliases",
  masterSurface: "cmux.master_surface", masterSession: "cmux.master_session", hostProbe: "compute.host_probe", hostSsh: "compute.host_ssh",
  probeTtl: "compute.probe_ttl_s", machineAliases: "compute.machine_aliases", services: "compute.services", claudeDir: "stats.claude_dir", statsBackfillDays: "stats.backfill_days",
  runDirs: "stats.run_dirs", port: "server.port", bind: "server.bind", importTable: "board.import_table",
  needsLimit: "voice.needs_limit", requireReason: "agents.require_reason", localNames: "secrets.local_names",
} as const;

export interface Config {
  dataDir: string; trackerFile: string | null; docDirs: string[]; statusFile: string | null;
  statusLines: { label: string; pattern: string }[]; autocompactLog: string | null; repoAliases: Record<string, string>;
  masterSurface: string | null; masterSession: string | null; hostProbe: string[] | null; hostSsh: Record<string, string>; probeTtl: number;
  machineAliases: Record<string, string>; services: { label: string; pattern: string }[];
  claudeDir: string; statsBackfillDays: number; runDirs: string[]; port: number; bind: string; importTable: string;
  needsLimit: number; requireReason: boolean; localNames: string[];
}

/** Live settings view (env overrides kept for a few, for tests and one-off runs). */
export const CONFIG: Config = new Proxy({} as Config, {
  get(_, prop: string) {
    const key = (KEYS as Record<string, string>)[prop];
    if (!key) return undefined;
    const envOverride = { dataDir: env("DATA_DIR"), masterSurface: env("MASTER_SURFACE"), claudeDir: env("CLAUDE_DIR"), port: env("PORT") }[prop as "port"];
    if (envOverride !== undefined) return prop === "port" ? Number(envOverride) : prop === "dataDir" || prop === "claudeDir" ? expand(envOverride) : envOverride;
    const { getSetting, SCHEMA } = require("./settings") as typeof import("./settings"); // lazy: settings → store → config
    const v = current ? getSetting(current, key) : SCHEMA[key].default; // no database open (pure code, tests): the neutral default
    return (prop === "dataDir" || prop === "claudeDir") && typeof v === "string" ? expand(v) : v;
  },
});

/** A path under the data dir. */
export const inData = (rel: string) => `${CONFIG.dataDir}/${rel}`;
