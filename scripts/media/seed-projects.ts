#!/usr/bin/env bun
// A fictional multi-project board: one owner juggling five projects at once (Atlas, Beacon, Comet, Delta,
// Ember), each a domain goal (key domain:<id>) with its own panes, items, approvals, runs, jobs and ledger
// rows, across three machines. Like seed-demo.ts, nothing on this machine is read: a throwaway folder holds
// the SQLite file, a fake HOME and fake cmux, fleetq and ps binaries.
//
//   bun scripts/media/seed-projects.ts [dir] --serve [--port N]   seed and keep a server running
//   As a module: `await startProjects(dir, port)` returns { url, env, cli, stop }.
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { demoEnv, makeCli } from "./seed-demo";

const ROOT = `${import.meta.dir}/../..`;
export const PROJECTS_DIR = "/tmp/chaos-projects";
const NOW = Date.now();
const MIN = 60_000;

type Proj = { id: string; title: string; note: string };
export const PROJECTS: Proj[] = [
  { id: "atlas", title: "Atlas", note: "Mapping service: tile cache, routing API, v3 launch." },
  { id: "beacon", title: "Beacon", note: "Alerting app: push fan-out, quiet hours, on-call rota." },
  { id: "comet", title: "Comet", note: "Data pipeline: nightly ingest, backfill, schema v2." },
  { id: "delta", title: "Delta", note: "Mobile client: iOS and Android release train." },
  { id: "ember", title: "Ember", note: "Model evals: arena runs, judge rubric, leaderboard." },
];

type Pane = { name: string; proj: string; status: "busy" | "waiting" | "idle"; host: string };
const PANES: Pane[] = [
  { name: "atlas-master", proj: "atlas", status: "waiting", host: "laptop" },
  { name: "atlas-tiles", proj: "atlas", status: "busy", host: "build-1" },
  { name: "atlas-routing", proj: "atlas", status: "busy", host: "build-1" },
  { name: "atlas-docs", proj: "atlas", status: "idle", host: "laptop" },
  { name: "beacon-master", proj: "beacon", status: "busy", host: "laptop" },
  { name: "beacon-push", proj: "beacon", status: "waiting", host: "build-2" },
  { name: "beacon-oncall", proj: "beacon", status: "idle", host: "build-2" },
  { name: "beacon-web", proj: "beacon", status: "busy", host: "laptop" },
  { name: "comet-master", proj: "comet", status: "idle", host: "laptop" },
  { name: "comet-ingest", proj: "comet", status: "busy", host: "build-2" },
  { name: "comet-backfill", proj: "comet", status: "busy", host: "build-2" },
  { name: "comet-schema", proj: "comet", status: "waiting", host: "laptop" },
  { name: "delta-master", proj: "delta", status: "waiting", host: "laptop" },
  { name: "delta-ios", proj: "delta", status: "busy", host: "build-1" },
  { name: "delta-android", proj: "delta", status: "busy", host: "build-1" },
  { name: "delta-release", proj: "delta", status: "idle", host: "laptop" },
  { name: "ember-master", proj: "ember", status: "busy", host: "laptop" },
  { name: "ember-arena", proj: "ember", status: "busy", host: "gpu-box" },
  { name: "ember-judge", proj: "ember", status: "waiting", host: "gpu-box" },
  { name: "ember-board", proj: "ember", status: "idle", host: "laptop" },
];
const tty = (i: number) => `ttys${String(100 + i).padStart(3, "0")}`;
const pid = (i: number) => 52000 + i;

// [project, title, extras]; 12 per project, 60 in all.
type X = { owner?: string; needs?: string; kind?: string; prio?: number; claim?: boolean; done?: string; table?: string };
const I = (proj: string, list: [string, X?][]) => list.map(([t, x]) => [proj, t, x ?? {}] as [string, string, X]);
const ITEMS: [string, string, X][] = [
  ...I("atlas", [
    ["Approve the v3 tile style", { owner: "atlas-tiles", needs: "approve tile style B" }],
    ["Merge routing API !123", { owner: "atlas-routing", needs: "merge atlas !123 at 1a2b3c4d", kind: "pr" }],
    ["Tile cache misses after deploy", { owner: "atlas-tiles", prio: 0, claim: true }],
    ["Routing: avoid ferries option", { owner: "atlas-routing", claim: true }],
    ["Rate limit per API key", { owner: "atlas-routing" }],
    ["Docs: routing quickstart", { owner: "atlas-docs" }],
    ["Pick the v3 launch day", { needs: "decide on the board" }],
    ["Retina tiles at 512 px", { owner: "atlas-tiles", prio: 2 }],
    ["Self-host guide", { table: "Backlog" }],
    ["Offline tile packs", { table: "Backlog", kind: "idea" }],
    ["Tile server load test", { owner: "atlas-tiles", kind: "run" }],
    ["Release notes v2.9", { done: "published 2.9 notes" }],
  ]),
  ...I("beacon", [
    ["Quiet hours per user", { owner: "beacon-push", claim: true }],
    ["Approve push fan-out budget", { owner: "beacon-push", needs: "raise fan-out cap to 50k" }],
    ["On-call rota import from calendar", { owner: "beacon-oncall" }],
    ["Web inbox unread badge", { owner: "beacon-web", claim: true }],
    ["Merge escalation rules !88", { owner: "beacon-master", needs: "merge beacon !88", kind: "pr" }],
    ["Duplicate alerts on retry", { owner: "beacon-push", prio: 0 }],
    ["SMS fallback provider", { table: "Backlog", kind: "idea" }],
    ["Alert grouping by service", { owner: "beacon-web" }],
    ["Rotate the push signing key", { needs: "rotate the key by Friday" }],
    ["Load-test fan-out at 50k", { owner: "beacon-push", kind: "run" }],
    ["Status page widget", { table: "Backlog" }],
    ["Snooze from lock screen", { done: "merged !81" }],
  ]),
  ...I("comet", [
    ["Nightly ingest is late", { owner: "comet-ingest", prio: 0, claim: true }],
    ["Backfill March partitions", { owner: "comet-backfill", kind: "run", claim: true }],
    ["Schema v2: approve the column renames", { owner: "comet-schema", needs: "approve renames in schema-v2.md" }],
    ["Drop the legacy events table", { owner: "comet-schema", needs: "drop events_legacy after backup" }],
    ["Dedup key for late events", { owner: "comet-ingest" }],
    ["Cost report per source", { owner: "comet-master" }],
    ["Parquet compaction job", { owner: "comet-backfill" }],
    ["Data contract tests", { table: "Backlog" }],
    ["Streaming ingest spike", { table: "Backlog", kind: "idea" }],
    ["Alert on row-count drop", { owner: "comet-ingest", prio: 1 }],
    ["Retention policy draft", { owner: "comet-master" }],
    ["Backfill February", { done: "run r-118 done" }],
  ]),
  ...I("delta", [
    ["Ship 4.2 to the stores", { owner: "delta-release", needs: "submit 4.2 build 812" }],
    ["iOS crash on rotate", { owner: "delta-ios", prio: 0, claim: true }],
    ["Android widget dark mode", { owner: "delta-android", claim: true }],
    ["Merge deep links !123", { owner: "delta-ios", needs: "merge delta !123", kind: "pr" }],
    ["Pick the 4.3 feature list", { needs: "decide on the board" }],
    ["Accessibility labels pass", { owner: "delta-ios" }],
    ["Android startup time", { owner: "delta-android", prio: 1 }],
    ["Beta tester invite flow", { owner: "delta-release" }],
    ["Tablet layout", { table: "Backlog", kind: "idea" }],
    ["Watch complication", { table: "Backlog", kind: "idea" }],
    ["Store screenshots refresh", { owner: "delta-release" }],
    ["4.1 hotfix", { done: "shipped 4.1.1" }],
  ]),
  ...I("ember", [
    ["Arena run 14: four lanes", { owner: "ember-arena", kind: "run", claim: true }],
    ["Approve judge rubric v3", { owner: "ember-judge", needs: "adopt rubric v3" }],
    ["Leaderboard page", { owner: "ember-board", claim: true }],
    ["Judge disagreement over 20%", { owner: "ember-judge", prio: 0 }],
    ["Merge replay cache !57", { owner: "ember-master", needs: "merge ember !57", kind: "pr" }],
    ["Paid run over the cap: go?", { owner: "ember-master", needs: "run arena 15 with cap 80 USD" }],
    ["Seed the hold-out set", { owner: "ember-arena" }],
    ["Cost per lane chart", { owner: "ember-board" }],
    ["Prompt cache hit rate", { owner: "ember-arena", prio: 2 }],
    ["Human eval sample", { table: "Backlog" }],
    ["Multi-judge ensemble", { table: "Backlog", kind: "idea" }],
    ["Arena run 13", { done: "run r-131 done" }],
  ]),
];

const PROJECT_COLORS: Record<string, string> = { atlas: "#4aa3ff", beacon: "#ff7f50", comet: "#2ec4b6", delta: "#a29bfe", ember: "#ffd166" };

function fakeBins(dir: string) {
  const bin = `${dir}/bin`;
  mkdirSync(bin, { recursive: true });
  const sh = (name: string, body: string) => { writeFileSync(`${bin}/${name}`, `#!/bin/sh\n${body}\n`); chmodSync(`${bin}/${name}`, 0o755); };
  sh("cmux", `[ "$1" = tree ] && cat "${dir}/tree.json"; exit 0`);
  sh("fleetq", `case "$2" in queues) cat "${dir}/fleetq-queues.json";; jobs) cat "${dir}/fleetq-jobs.json";; esac; exit 0`);
  const ttys = PANES.map((_, i) => `${pid(i)} ${tty(i)}`).join("\\n");
  sh("ps", `case "$*" in *tty=*) printf '${ttys}\\n';; *) printf '  501     1  42.0   01:12:09 node\\n';; esac`);
  sh("vm_stat", `cat <<'EOF'\nMach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                              210000.\nPages active:                            820000.\nPages inactive:                          640000.\nEOF`);
  writeFileSync(`${dir}/tree.json`, JSON.stringify({ windows: [{ ref: "window:1", workspaces: PROJECTS.map((p, n) => ({
    title: p.id, ref: `workspace:${n + 1}`,
    panes: PANES.filter((x) => x.proj === p.id).map((x) => ({ surfaces: [{ type: "terminal", tty: tty(PANES.indexOf(x)), title: x.name, ref: `surface:${10 + PANES.indexOf(x)}` }] })),
  })) }] }));
  const host = (name: string, active: number, runners: number, load1: number, cores: number, freeGb: number) => ({
    name, active, runners, queued_here: 0, active_heavy: active ? 1 : 0, heavy_runners: 1, free_memory_bytes: freeGb * 2 ** 30,
    facts: { load1, cores, free_disk_bytes: 200 * 2 ** 30, available_memory_bytes: freeGb * 2 ** 30, physical_memory_bytes: 64 * 2 ** 30, memory_pressure: "normal" },
  });
  writeFileSync(`${dir}/fleetq-queues.json`, JSON.stringify({
    active_runners: 7,
    config: { cpu_count: 12, physical_memory_bytes: 32 * 2 ** 30, hosts: [{ name: "build-1", runners: 4 }, { name: "build-2", runners: 4 }, { name: "gpu-box", runners: 2 }] },
    hosts: [host("build-1", 3, 4, 7.8, 16, 21), host("build-2", 3, 4, 5.1, 16, 33), host("gpu-box", 1, 2, 9.4, 32, 48)],
  }));
  const busy = PANES.filter((p) => p.status === "busy" && p.host !== "laptop");
  writeFileSync(`${dir}/fleetq-jobs.json`, JSON.stringify({ jobs: [
    ...busy.map((p, i) => ({ job: { id: `${(0xa1000 + i).toString(16)}00000000`, state: "running", host: p.host, repo: `/src/${p.proj}`, kind: i % 2 ? "test" : "build", labels: [`pane=${p.name}`], priority: "normal",
      started_at_ms: NOW - (3 + i * 4) * MIN, submitted_at_ms: NOW - (4 + i * 4) * MIN, stats: { footprint_bytes: (900 + i * 300) * 2 ** 20 }, memory: { expected_bytes: 2 * 2 ** 30 } } })),
    { job: { id: "f0e1d2c3b4", state: "queued", host: null, repo: "/src/ember", kind: "eval", labels: ["pane=ember-judge", "heavy"], priority: "low", submitted_at_ms: NOW - 6 * MIN, memory: { expected_bytes: 8 * 2 ** 30 } } },
    { job: { id: "0badc0ffee", state: "failed", host: "build-2", repo: "/src/comet", kind: "test", labels: ["pane=comet-schema"], priority: "normal", started_at_ms: NOW - 50 * MIN, finished_at_ms: NOW - 41 * MIN, exit_code: 1, submitted_at_ms: NOW - 51 * MIN } },
  ] }));
}

function claudeDir(dir: string) {
  const c = `${dir}/claude`;
  mkdirSync(`${c}/sessions`, { recursive: true });
  PANES.forEach((p, i) => writeFileSync(`${c}/sessions/${pid(i)}.json`, JSON.stringify({
    kind: "interactive", pid: pid(i), sessionId: `5e55${String(i).padStart(4, "0")}-0000-4000-8000-${String(i).padStart(12, "0")}`, name: p.name, status: p.status, statusUpdatedAt: NOW - (i + 2) * MIN,
  })));
  return c;
}

export function seedProjects(dir = PROJECTS_DIR, port = 4798) {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  for (const d of ["home", "tmp", "data/needs.d"]) mkdirSync(`${dir}/${d}`, { recursive: true });
  fakeBins(dir);
  claudeDir(dir);
  const env = demoEnv(dir, port);
  const cli = makeCli(env);
  for (const [k, v] of [["onboarding.done", "true"], ["cmux.master_surface", "surface:99"]]) cli(["settings", "set", k, v]);
  for (const t of ["Backlog"]) cli(["table", "new", t]);
  for (const p of PANES) { cli(["pane", "tag", p.name, "Work"]); cli(["pane", "tags", p.name, `+${p.proj}`]); }
  const sync = Bun.spawnSync(["bun", "-e", `import { open } from "${ROOT}/store"; import { syncPanes } from "${ROOT}/importer"; await syncPanes(open());`], { env });
  if (sync.exitCode !== 0) throw new Error(`pane sync: ${sync.stderr}`);
  const goal: Record<string, number> = {};
  for (const p of PROJECTS) {
    goal[p.id] = cli(["item", "add", "Work", p.title, "--kind", "goal", "--key", `domain:${p.id}`, "--note", p.note, "--json"]).item.id;
  }
  for (const [proj, title, x] of ITEMS) {
    const args = ["item", "add", x.table ?? "Work", title, "--json"];
    if (x.owner) args.push("--owner", x.owner);
    if (x.kind) args.push("--kind", x.kind);
    if (x.needs) args.push("--needs-you", "true", "--ask", x.needs);
    const id: number = cli(args).item.id;
    cli(["item", "tag", String(id), `+${proj}`]);
    cli(["goal", "link", String(goal[proj]), String(id), "--contributes", title.toLowerCase()]);
    if (x.prio !== undefined) cli(["item", "priority", String(id), `P${x.prio}`, "--reason", "seed"], x.owner);
    if (x.claim) cli(["claim", String(id), "--pane", x.owner!], x.owner);
    if (x.done) cli(["item", "done", String(id), x.done], x.owner);
  }
  for (const [tag, color] of Object.entries(PROJECT_COLORS)) cli(["tag", "color", tag, color]);
  // Runs on the board's record (not fleetq), across the three machines.
  const runs: [string, string, string][] = [["ember-arena", "gpu-box", "arena run 14"], ["comet-backfill", "build-2", "backfill March"], ["atlas-tiles", "build-1", "tile load test"], ["beacon-push", "build-2", "fan-out 50k"]];
  for (const [pane, machine, label] of runs) cli(["run", "start", label, "--machine", machine, "--pane", pane], pane);
  // Ledger: grants, decisions, rows pending the owner.
  cli(["decide", "grant", "full-autonomy", "--scope", "merges with green checks", "--project", "atlas", "--evidence", "owner, 12-20"]);
  cli(["decide", "grant", "eval-runs", "--scope", "eval runs under 50 USD", "--project", "ember", "--evidence", "owner, 12-22"]);
  const rows: [string, string, string, string, string][] = [
    ["atlas", "merge", "Merge tile cache fix", "grant:full-autonomy", "applied"],
    ["atlas", "design", "Keep style A as fallback", "owner", "applied"],
    ["beacon", "merge", "Merge escalation rules", "owner", "pending owner"],
    ["beacon", "run", "Run fan-out load test", "judgment", "applied"],
    ["comet", "cleanup", "Drop events_legacy", "owner", "pending owner"],
    ["comet", "run", "Backfill March", "judgment", "applied"],
    ["delta", "release", "Submit 4.2 to review", "owner", "pending owner"],
    ["ember", "run", "Arena run 14", "grant:eval-runs", "applied"],
    ["ember", "run", "Arena run 15 over the cap", "owner", "pending owner"],
    ["ember", "design", "Judge rubric v3", "judgment", "applied"],
  ];
  for (const [project, kind, title, basis, status] of rows) cli(["decide", title, "--project", project, "--kind", kind, "--recommended", title.toLowerCase(), "--chosen", status === "applied" ? "done" : "", "--basis", basis, "--status", status], `${project}-master`);
  return { env, cli, goal };
}

export async function startProjects(dir = PROJECTS_DIR, port = 4798) {
  const { env, cli, goal } = seedProjects(dir, port);
  const server = Bun.spawn(["bun", `${ROOT}/cli.ts`, "serve"], { env, stdout: "ignore", stderr: "inherit" });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${url}/api/state`)).status < 500) break; } catch {}
    await Bun.sleep(150);
  }
  return { url, env, cli, goal, server, stop: () => server.kill() };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const portAt = args.indexOf("--port");
  const port = portAt >= 0 ? Number(args[portAt + 1]) : 4798;
  const dir = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--port") ?? PROJECTS_DIR;
  if (args.includes("--serve")) {
    const d = await startProjects(dir, port);
    console.log(`projects board at ${d.url} (data in ${dir}); Ctrl-C stops`);
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { d.stop(); process.exit(0); });
    await new Promise(() => {});
  } else {
    seedProjects(dir, port);
    console.log(`seeded ${dir}`);
  }
}
