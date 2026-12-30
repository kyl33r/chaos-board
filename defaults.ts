// Neutral product defaults: the only file where literal ports, addresses and paths may appear
// (test/literals.test.ts enforces this). Deployment values live in the settings table.
import { homedir } from "node:os";

const home = homedir();
const xdgData = process.env.XDG_DATA_HOME || `${home}/.local/share`;

export const DEFAULTS = {
  /** The database: the only setting outside the database itself (override with CHAOS_DB). */
  db: `${xdgData}/chaos-board/chaos.db`,
  dataDir: `${xdgData}/chaos-board`,
  /** The user's cache folder: with data.dir, where chaos spawn reads a brief from unless spawn.brief_roots says otherwise. */
  cacheDir: process.env.XDG_CACHE_HOME || `${home}/.cache`,
  claudeDir: `${home}/.claude`,
  port: 4790,
  portMin: 1024,
  portMax: 65535,
  bind: "127.0.0.1",
  /** The HTTPS port chaos network serve asks tailscale serve to answer on, on the tailnet (docs/network.md). */
  tailnetHttpsPort: 443,
  /** Valid range for the web UI port setting. */
  portMin: 1024,
  portMax: 65535,
  /** Op files for chaos ops (docs/ops.md), kept outside the repo (setting ops.dir, or CHAOS_OPS_DIR). */
  opsDir: `${xdgData}/chaos-board/ops`,
  /** Backups folder name, next to the database (setting data.backup_dir overrides). */
  backupDir: "backups",
  /** Legacy JSON config files, migrated into settings once. */
  legacyConfig: [`${home}/.config/chaos-board/config.json`],
  /** Names a source may use for the machine it runs on; the Resources page folds them into this machine. */
  localNames: ["local", "localhost", "127.0.0.1", "::1", "this mac", "this machine"],
  /** Host names that reach this machine's loopback: a media capture stays on them (media.ts). */
  loopbackHosts: ["localhost", "127.0.0.1", "[::1]", "::1"],
  /** Prepended to PATH for commands a pane move runs on another machine (a non-login ssh shell misses these). */
  remotePath: "$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin",
  /** The table a fresh board starts with. */
  firstTable: "Work",
} as const;
