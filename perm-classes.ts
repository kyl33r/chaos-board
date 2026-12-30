// What each board command is, for audit mode (docs/permissions.md, "Audit mode"). In audit mode an
// agent's command with no rule runs if its class is a "go" class (the autonomy policy's P-go), is refused if
// it is a "gate" class (A-gate), and a "secret" command always needs an exact allow rule. A command this
// table doesn't name is refused in audit mode, and test/perm-audit.test.ts fails until it is classified.
// Matching: the longest prefix of the command line's words wins ("item purge" over "item").

export type Kind = "go" | "gate" | "secret";
export interface Klass { id: string; kind: Kind; label: string; commands: string[] }

export const CLASSES: Klass[] = [
  {
    id: "P2", kind: "go", label: "board reads, item and goal updates, filing items, tags, runs, processes, game",
    commands: [
      "focus", "table list", "search", "find", "show", "history", "trash", "kinds", "mine", "next", "projects", "brief", "needs", "about", "stats", "events",
      "actors list", "ops list", "view url", "link", "view", "approval request", "approval check", "approval relay", "token list", "token revoke", "approval list", "approval show", "approval revoke", "approval passkeys", "open", "prompt", "ask-master", "approvals", "denials list", "denials show", "export",
      "item", "step", "claim", "goal", "goals", "ask", "tag", "pane tag", "pane tags", "panes",
      "table new", "table rename", "table rank", "table park", "table unpark",
      "run", "compute", "procs", "proc tag", "proc untag", "schedules", "schedule sources", "schedule requests", "schedule drop",
      "game", "focus close preview", "focus close request", "focus close notices", "focus close notify", "storage", "storage clean request", "storage clean grants", "storage clean revoke", "resources", "version next", "jobs", "cleanup", "fleet", "plugin list", "plugin grants", "plugin revoke",
      "network devices", "network remove", "network serve status", "network serve off",
      "service status", "train show", "train list", "spawn list", "follow list", "follow poll",
      "move status", "move ready", // a pane move's state, and the moving pane's own "stopped at a clean point" (pane-move.ts)
      "health connection", // each machine's connection health, read-only (conn-health.ts)
      "decide", "decide supersede", "decide start", "decide finish", "decide list", "decide kind", "decide review", "decisions", "decision", "grants", "grant list", "grant show", "grant explain", "grant kinds", "grant can",
      "layout", "card",
      "canvas", // the canvas service: drawing a view, a node's details, your own pins and selection (canvas.ts)
      "attach", "shot", "media list", "media show", "media open", "media verify", "media clean request",
      "identity list", "identity status", "identity verify", "identity uses", "identity need", "identity lease", "identity release", "identity revoke", "identity env", "identity repo",
    ],
  },
  { id: "A4", kind: "gate", label: "config of shared systems: schedules (crontab, launchd), onboarding", commands: ["schedule add", "schedule rm", "schedule apply", "schedule label", "schedule source add", "schedule source rm", "onboarding", "resources memory apply", "resources cpu apply", "resources gpu apply", "identity run"] },
  { id: "A1", kind: "gate", label: "merges: a merge train runs under the owner's approval for its exact list", commands: ["train run"] },
  { id: "spawn", kind: "gate", label: "starting agent sessions: chaos spawn needs an exact allow rule", commands: ["spawn"] },
  { id: "A5", kind: "gate", label: "acting on sessions and panes that aren't the caller's", commands: ["act", "panes close", "panes merge", "move", "move cancel"] },
  { id: "A7", kind: "gate", label: "deleting data or replacing it in bulk", commands: ["item purge", "table delete", "tag delete", "import json", "focus close", "focus reopen", "storage clean", "resources storage apply", "decide import", "media rm", "media clean"] },
  {
    id: "secret", kind: "secret", label: "secrets, permissions, settings, the board's OS service, backups: always an exact allow rule",
    commands: ["secrets", "secret", "perms", "settings", "service", "backup", "plugin grant", "resources storage grant", "resources memory grant", "resources cpu grant", "resources gpu grant", "identity grant", "identity add", "identity login", "identity retire", "identity import", "decide grant", "grants reviewed", "owner", "decide ok", "decide question", "decide reverse", "decide link", "approve", "approval decline", "approval enroll", "approval passkey", "token mint", "network add", "network serve", "network serve on"],
  },
];

const RULES = CLASSES.flatMap((k) => k.commands.map((prefix) => ({ prefix, k }))).sort((a, b) => b.prefix.length - a.prefix.length);

/** The class of a command line (its words as `canonical` spells them); null when the table doesn't name it. */
export function classify(cmd: string): Klass | null {
  const c = cmd.trim().replace(/\s+/g, " ");
  return RULES.find(({ prefix }) => c === prefix || c.startsWith(`${prefix} `))?.k ?? null;
}
