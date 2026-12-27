#!/usr/bin/env bun
// A fictional demo board for screenshots and the demo video: a small team building "Skyline", a
// weather app. Everything the server reads comes from a throwaway folder: the SQLite file, a fake
// HOME, a fake Claude dir (sessions and transcripts for panes, Stats and Denied) and fake `cmux`,
// `fleetq`, `ps` and `vm_stat` binaries first on PATH. Nothing on this machine is read: not the real
// board, not ~/.claude, not cmux or fleetq.
//
//   bun scripts/media/seed-demo.ts [dir]           seed, then print the env to serve it by hand
//   bun scripts/media/seed-demo.ts [dir] --serve   seed and keep a server running (Ctrl-C stops)
//
// As a module: `await startDemo(dir)` seeds and serves, and returns { url, env, cli, stop }.
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";

const ROOT = `${import.meta.dir}/../..`;
export const DEFAULT_DIR = "/tmp/chaos-demo";
const NOW = Date.now();
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

// ---- panes: title, cmux tty, Claude status, table, topic tags --------------------------------------

type Pane = { name: string; tty: string; status: "busy" | "waiting" | "idle"; table: string; tags: string[]; since: number; exits?: boolean; limited?: boolean };
const PANES: Pane[] = [
  { name: "forecast-api", tty: "ttys001", status: "busy", table: "Work", tags: ["forecast", "api"], since: 12 * MIN },
  { name: "ios-app", tty: "ttys002", status: "busy", table: "Work", tags: ["ios"], since: 4 * MIN },
  { name: "radar-maps", tty: "ttys003", status: "waiting", table: "Work", tags: ["radar", "maps"], since: 9 * MIN },
  { name: "web-ui", tty: "ttys004", status: "busy", table: "Work", tags: ["web", "design"], since: 2 * MIN },
  { name: "push-alerts", tty: "ttys005", status: "idle", table: "Backlog", tags: ["alerts"], since: 41 * MIN },
  { name: "android-app", tty: "ttys006", status: "idle", table: "Work", tags: ["android"], since: 23 * MIN, limited: true },
  { name: "docs-site", tty: "ttys007", status: "idle", table: "Backlog", tags: ["docs"], since: 3 * HOUR, exits: true },
  { name: "garden-bot", tty: "ttys008", status: "idle", table: "Parked", tags: ["home"], since: 2 * HOUR },
];
const pid = (i: number) => 41000 + i;
const sid = (p: Pane) => `5e55${p.name.replace(/[^a-z]/g, "").padEnd(8, "0").slice(0, 8)}-0000-4000-8000-${String(PANES.indexOf(p)).padStart(12, "0")}`;

// ---- items: [table, title, brief, tags, extras] ------------------------------------------------------

type Extra = { owner?: string; needs?: boolean; pr?: number; kind?: string; prio?: number; claim?: boolean; pinned?: boolean; done?: string };
const ITEMS: [string, string, string, string[], Extra?][] = [
  ["Work", "Hourly forecast endpoint returns stale data after midnight UTC", "Cache key uses the local date; switch to the station's timezone and add a test for the rollover.", ["forecast", "api", "bug"], { owner: "forecast-api", prio: 0, claim: true }],
  ["Work", "Approve the new radar colour scale", "Two options rendered side by side in the brief; pick one so the tiles can be regenerated tonight.", ["radar", "design"], { owner: "radar-maps", needs: true }],
  ["Work", "Add severe-weather banner to the iOS home screen", "Banner reads from /alerts/active; dismiss state per alert id; VoiceOver label.", ["ios", "alerts", "launch"], { owner: "ios-app", prio: 1, claim: true }],
  ["Work", "Speed up first paint on the web dashboard", "LCP is 3.1 s on mid phones. Lazy-load the radar tiles and inline the critical CSS.", ["web", "perf"], { owner: "web-ui", prio: 1, claim: true }],
  ["Work", "PR: hourly chart tooltips", "Shows feels-like, wind and rain chance on hover; keyboard reachable.", ["web", "design"], { owner: "web-ui", pr: 214, kind: "pr" }],
  ["Work", "PR: retry station fetches with backoff", "Three tries, jittered; metrics for each retry.", ["forecast", "api"], { owner: "forecast-api", pr: 211, kind: "pr" }],
  ["Work", "Android widget crashes on rotation", "Reproduces on API 34 only. The widget host recreates the view before the data loads.", ["android", "bug"], { owner: "android-app", prio: 0 }],
  ["Work", "Choose the launch date for v2.0", "Marketing wants a Tuesday; App Review takes ~2 days. Options in the brief.", ["launch"], { needs: true, pinned: true }],
  ["Work", "Radar tiles: render at 2x for retina screens", "Tiles look soft on retina. Generate 512 px tiles and serve by DPR.", ["radar", "maps", "perf"], { owner: "radar-maps", prio: 2 }],
  ["Work", "Write release notes for 1.9", "Short, friendly, three bullets max.", ["docs", "launch"], { done: "published in the 1.9 release" }],
  ["Work", "PR: pollen index card", "New card under the 10-day forecast.", ["ios", "forecast"], { pr: 205, kind: "pr", done: "merged #205" }],
  ["Backlog", "Push alerts: quiet hours per user", "Respect the phone's Focus mode; default quiet 22:00-07:00.", ["alerts"], { owner: "push-alerts", prio: 2 }],
  ["Backlog", "Docs: self-hosting the forecast API", "Docker compose, env vars, the station list.", ["docs", "api"], { owner: "docs-site" }],
  ["Backlog", "Offline mode for the iOS app", "Keep the last forecast for 6 hours; show its age.", ["ios", "idea"], { kind: "idea" }],
  ["Backlog", "Accessibility pass on the web dashboard", "Contrast on the rain bars; focus order in the city picker.", ["web", "a11y"]],
  ["Backlog", "Snow depth layer on the radar map", "Source data is daily; show it as a separate toggle.", ["radar", "maps", "idea"], { kind: "idea" }],
  ["Backlog", "Load-test the alerts fan-out at 50k users", "Run on the build hosts overnight; watch the queue depth.", ["alerts", "perf", "infra"], { owner: "push-alerts", kind: "run" }],
  ["Backlog", "Rotate the maps tile-server token before it expires", "Expires in 9 days; see Secrets.", ["infra", "maps"], { needs: true }],
  ["Backlog", "Dark mode for the Android widget", "", ["android", "design"]],
  ["Personal", "Book the dentist", "", ["life"]],
  ["Personal", "Read: 'Designing Data-Intensive Applications' ch. 5", "Replication; notes in the reading log.", ["reading"]],
  ["Personal", "Renew the domain for the team blog", "Auto-renew failed; card expired.", ["life"], { done: "renewed for 2 years" }],
  ["Parked", "Garden watering bot: soil sensor calibration", "Parked until spring.", ["home"], { owner: "garden-bot" }],
  ["Parked", "Apple Watch complication", "Wait for the v2.0 launch.", ["ios", "idea"], { kind: "idea" }],
  ["Parked", "Port the API to a new runtime", "Benchmarks first.", ["api", "idea"], { kind: "idea" }],
];
const TAG_COLORS: Record<string, string> = {
  forecast: "#4aa3ff", api: "#7c8cff", bug: "#ff5c6c", radar: "#2ec4b6", design: "#ff9f43", ios: "#a29bfe", launch: "#ffd166",
  web: "#06d6a0", perf: "#f78fb3", android: "#8bc34a", alerts: "#ff7f50", docs: "#94a3b8", maps: "#26a69a", infra: "#b388ff",
};

// ---- fake binaries ------------------------------------------------------------------------------------

function fakeBins(dir: string) {
  const bin = `${dir}/bin`;
  mkdirSync(bin, { recursive: true });
  const sh = (name: string, body: string) => { writeFileSync(`${bin}/${name}`, `#!/bin/sh\n${body}\n`); chmodSync(`${bin}/${name}`, 0o755); };
  // cmux: only `tree` answers (from tree.json); everything else (send, focus) is a no-op.
  sh("cmux", `[ "$1" = tree ] && cat "${dir}/tree.json"; exit 0`);
  sh("fleetq", `case "$2" in queues) cat "${dir}/fleetq-queues.json";; jobs) cat "${dir}/fleetq-jobs.json";; esac; exit 0`);
  // ps: the pane tty lookup (-o pid=,tty= -p …) and the Compute process list (-Ao …).
  const ttys = PANES.map((p, i) => `${pid(i)} ${p.tty}`).join("\\n");
  sh("ps", `case "$*" in *tty=*) printf '${ttys}\\n';; *) cat "${dir}/ps.txt";; esac`);
  sh("vm_stat", `cat <<'EOF'\nMach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                              210000.\nPages active:                            820000.\nPages inactive:                          640000.\nPages speculative:                        40000.\nPages purgeable:                          30000.\nEOF`);
  writeFileSync(`${dir}/ps.txt`, [
    "  501     1  92.4   01:12:09 node", "  612     1  61.0   00:41:33 xcodebuild", "  640   612  48.2   00:40:58 swift-frontend",
    "  702     1  23.7   03:02:10 chrome", "  733     1  12.1   00:05:44 bun", "  790     1   6.3   02:14:00 postgres", "  801     1   2.2   05:00:01 redis-server",
  ].join("\n") + "\n");
}

function writeTree(dir: string, panes: Pane[]) {
  const ws = (title: string, list: Pane[], n: number) => ({
    title, ref: `workspace:${n}`,
    panes: list.map((p) => ({ surfaces: [{ type: "terminal", tty: p.tty, title: p.name, ref: `surface:${10 + PANES.indexOf(p)}` }] })),
  });
  const byTable = (t: string) => panes.filter((p) => p.table === t);
  writeFileSync(`${dir}/tree.json`, JSON.stringify({ windows: [{ ref: "window:1", workspaces: [ws("skyline", byTable("Work"), 1), ws("later", [...byTable("Backlog"), ...byTable("Parked")], 2)] }] }));
}

function fleetq(dir: string) {
  const host = (name: string, active: number, runners: number, load1: number, cores: number, freeGb: number, diskGb: number, queued = 0) => ({
    name, active, runners, queued_here: queued, active_heavy: active ? 1 : 0, heavy_runners: 1,
    free_memory_bytes: freeGb * 2 ** 30,
    facts: { load1, cores, free_disk_bytes: diskGb * 2 ** 30, available_memory_bytes: freeGb * 2 ** 30, physical_memory_bytes: 64 * 2 ** 30, memory_pressure: load1 / cores > 1 ? "warn" : "normal" },
  });
  const job = (id: string, state: string, h: string | null, repo: string, check: string, pane: string, ageMin: number, mem: number) => ({
    job: { id: `${id}0000000000`, state, host: h, repo: `/src/${repo}`, kind: check, labels: [`pane=${pane}`], priority: "normal",
      started_at_ms: NOW - ageMin * MIN, submitted_at_ms: NOW - ageMin * MIN, stats: { footprint_bytes: mem * 2 ** 20 }, memory: { expected_bytes: mem * 2 ** 20 } },
  });
  writeFileSync(`${dir}/fleetq-queues.json`, JSON.stringify({
    active_runners: 5,
    config: { cpu_count: 12, physical_memory_bytes: 32 * 2 ** 30, hosts: [{ name: "build-1", runners: 4, memory_cap: "48G", disk_high_water: "40G" }, { name: "build-2", runners: 4, memory_cap: "48G" }, { name: "gpu-box", runners: 2, memory_cap: "96G" }] },
    hosts: [host("build-1", 3, 4, 7.8, 16, 21, 180), host("build-2", 2, 4, 3.1, 16, 33, 240, 1), host("gpu-box", 0, 2, 0.4, 32, 88, 31)],
  }));
  writeFileSync(`${dir}/fleetq-jobs.json`, JSON.stringify({
    jobs: [
      job("a1c9e2f0", "running", "build-1", "skyline-ios", "test", "ios-app", 6, 5400),
      job("b7d10c33", "running", "build-1", "skyline-api", "test", "forecast-api", 2, 1800),
      job("c0ffee12", "running", "build-1", "skyline-web", "build", "web-ui", 1, 2300),
      job("d4e5f6a7", "running", "build-2", "skyline-android", "assemble", "android-app", 11, 6100),
      job("e8f9a0b1", "running", "build-2", "skyline-api", "lint", "forecast-api", 1, 600),
      { job: { id: "f1e2d3c4b5", state: "queued", host: "build-2", repo: "/src/skyline-web", kind: "e2e", labels: ["pane=web-ui", "build-2"], priority: "normal", submitted_at_ms: NOW - 3 * MIN, memory: { expected_bytes: 3 * 2 ** 30 } } },
      { job: { id: "0a9b8c7d6e", state: "queued", host: null, repo: "/src/skyline-api", kind: "loadtest", labels: ["pane=push-alerts", "heavy"], priority: "low", submitted_at_ms: NOW - 8 * MIN, memory: { expected_bytes: 8 * 2 ** 30 } } },
    ],
  }));
}

// ---- fake Claude dir: sessions (panes), transcripts (Stats, context, Denied, limited) -------------------

function claudeDir(dir: string) {
  const c = `${dir}/claude`;
  mkdirSync(`${c}/sessions`, { recursive: true });
  PANES.forEach((p, i) => writeFileSync(`${c}/sessions/${pid(i)}.json`, JSON.stringify({
    kind: "interactive", pid: pid(i), sessionId: sid(p), name: p.name, status: p.status, statusUpdatedAt: NOW - p.since,
  })));
  // Deterministic pseudo-random usage: ~7 days of calls per pane, heavier for busy panes.
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const weight: Record<string, number> = { "forecast-api": 1.6, "ios-app": 1.3, "web-ui": 1.1, "radar-maps": 0.9, "android-app": 0.8, "push-alerts": 0.5, "docs-site": 0.35, "garden-bot": 0.15 };
  PANES.forEach((p) => {
    const proj = `${c}/projects/-src-skyline-${p.name}`;
    mkdirSync(proj, { recursive: true });
    const lines: string[] = [];
    let n = 0;
    for (let t = NOW - 7 * DAY; t < NOW - p.since; t += (6 + rnd() * 30) * MIN / weight[p.name]) {
      const h = new Date(t).getHours();
      if (h < 8 && rnd() < 0.85) continue; // quieter at night
      const reload = rnd() < 0.015;
      const ctx = 40_000 + Math.floor(rnd() * 120_000);
      lines.push(JSON.stringify({
        type: "assistant", isSidechain: false, timestamp: iso(t), cwd: `/src/skyline/${p.name}`,
        message: { id: `msg_demo_${p.name}_${++n}`, model: "claude-opus-demo", usage: {
          input_tokens: 200 + Math.floor(rnd() * 3000), output_tokens: 300 + Math.floor(rnd() * 4000),
          cache_creation_input_tokens: reload ? 210_000 : Math.floor(rnd() * 8000), cache_read_input_tokens: ctx,
        } },
      }));
    }
    if (p.limited) lines.push(JSON.stringify({ type: "assistant", isSidechain: false, isApiErrorMessage: true, timestamp: iso(NOW - p.since), message: { content: [{ type: "text", text: "Usage limit reached · resets at 4pm" }] } }));
    lines.push(...denials(p.name, `/src/skyline/${p.name}`));
    writeFileSync(`${proj}/${sid(p)}.jsonl`, lines.join("\n") + "\n");
  });
  return c;
}

/** Tool calls the classifier, the person or a hook refused, all harmless-looking, in three live panes. */
function denials(pane: string, cwd: string): string[] {
  const out: string[] = [];
  let k = 0;
  const no = "Permission for this action has been denied by the auto mode classifier. Reason: deploys need the person's ok.";
  const pair = (ago: number, name: string, input: object, text: string) => {
    const id = `toolu_demo${++k}`, at = iso(NOW - ago);
    out.push(JSON.stringify({ type: "assistant", cwd, timestamp: at, message: { content: [{ type: "tool_use", id, name, input }] } }));
    out.push(JSON.stringify({ type: "user", timestamp: at, message: { content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: true }] } }));
  };
  if (pane === "forecast-api") {
    pair(27 * MIN, "Bash", { command: "npm run migrate -- --env staging", description: "Run the station-timezone migration on staging" }, no.replace("deploys", "staging changes"));
    pair(6 * MIN, "Bash", { command: "curl -X POST https://staging.skyline.example/admin/cache/flush", description: "Flush the forecast cache" }, "Permission to use Bash has been denied. The user said no.");
  }
  if (pane === "ios-app") pair(14 * MIN, "Bash", { command: "fastlane beta", description: "Upload the banner build to TestFlight" }, no.replace("deploys", "uploads to TestFlight"));
  if (pane !== "web-ui") return out;
  pair(38 * MIN, "Bash", { command: "npm run deploy:staging", description: "Deploy the dashboard to staging" }, no);
  pair(31 * MIN, "Bash", { command: "npm run build -- --analyze", description: "Build with the bundle analyzer" }, "Permission to use Bash has been denied. The user said no.");
  pair(22 * MIN, "Bash", { command: "git push origin main", description: "Push the tooltip fix" }, "Permission for this action has been denied by the auto mode classifier. Reason: pushes to the default branch need review.");
  pair(21 * MIN, "Bash", { command: "git push origin main", description: "Push the tooltip fix" }, "Permission for this action has been denied by the auto mode classifier. Reason: pushes to the default branch need review.");
  pair(9 * MIN, "Write", { file_path: `${cwd}/vite.config.ts`, content: "export default {\n  build: { cssCodeSplit: false },\n};\n" }, "Blocked by the PreToolUse hook: config files are reviewed by a person");
  pair(4 * MIN, "Bash", { command: "rm -rf node_modules/.cache", description: "Clear the build cache" }, no.replace("deploys", "deletes"));
  return out;
}

// ---- seeding through the CLI --------------------------------------------------------------------------

export function demoEnv(dir: string, port: number) {
  const env: Record<string, string> = {
    PATH: `${dir}/bin:${process.env.PATH}`, HOME: `${dir}/home`, TMPDIR: `${dir}/tmp`, LANG: "en_US.UTF-8", TZ: process.env.TZ ?? "UTC",
    CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: `${dir}/data`, CHAOS_CLAUDE_DIR: `${dir}/claude`, CHAOS_PORT: String(port),
  };
  return env;
}

export function makeCli(env: Record<string, string>) {
  return (args: string[], as?: string, stdin?: string) => {
    const r = Bun.spawnSync(["bun", `${ROOT}/cli.ts`, ...args], { env: { ...env, ...(as ? { OM_PANE: as } : {}) }, stdin: stdin ? Buffer.from(stdin) : undefined });
    const out = r.stdout.toString();
    if (r.exitCode !== 0) throw new Error(`chaos ${args.join(" ")}: ${out}${r.stderr}`);
    return out.trim().startsWith("{") || out.trim().startsWith("[") ? JSON.parse(out) : out;
  };
}

export function seed(dir: string, port = 4797) {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  for (const d of ["home", "tmp", "data/needs.d"]) mkdirSync(`${dir}/${d}`, { recursive: true });
  fakeBins(dir);
  writeTree(dir, PANES);
  fleetq(dir);
  claudeDir(dir);
  // One imported prompt for the Approvals page (needs.d rows are another tool's asks for the owner).
  writeFileSync(`${dir}/data/needs.d/release.tsv`, "high\t-\tNEEDS YOU · sign the App Store export compliance form\trelease checklist\tthe build is waiting on it\n");
  const env = demoEnv(dir, port);
  const cli = makeCli(env);

  cli(["settings", "set", "onboarding.done", "true"]);
  cli(["settings", "set", "ui.theme", "synthwave84"]);
  cli(["settings", "set", "cmux.master_surface", "surface:99"]);
  cli(["settings", "set", "secrets.local_names", '["build-mac"]']);
  for (const t of ["Backlog", "Personal", "Parked"]) cli(["table", "new", t]);
  cli(["table", "park", "Parked", "--reason", "demo"]);
  for (const p of PANES) {
    cli(["pane", "tag", p.name, p.table]);
    cli(["pane", "tags", p.name, p.tags.map((t) => `+${t}`).join(" ")]);
  }
  // Sync the panes once (from the fake cmux tree) before adding items, so their owners are live panes
  // from the start and the owner-cleanup rule never releases them.
  const sync = Bun.spawnSync(["bun", "-e", `import { open } from "${ROOT}/store"; import { syncPanes } from "${ROOT}/importer"; await syncPanes(open());`], { env });
  if (sync.exitCode !== 0) throw new Error(`pane sync: ${sync.stderr}`);
  const ids: number[] = [];
  for (const [table, title, note, tags, x = {}] of ITEMS) {
    const args = ["item", "add", table, title, "--json"];
    if (note) args.push("--note", note);
    if (x.owner) args.push("--owner", x.owner);
    if (x.kind) args.push("--kind", x.kind);
    if (x.needs) args.push("--needs-you", "true");
    if (x.pinned) args.push("--pinned", "true");
    if (x.pr) args.push("--key", `pr:skyline!${x.pr}`, "--link", `https://github.com/example/skyline/pull/${x.pr}`);
    const r = cli(args);
    const id: number = r.item.id;
    ids.push(id);
    cli(["item", "tag", String(id), tags.map((t) => `+${t}`).join(" ")]);
    if (x.prio !== undefined) cli(["item", "priority", String(id), `P${x.prio}`, "--reason", "demo"], x.owner);
    if (x.claim) cli(["claim", String(id), "--pane", x.owner!], x.owner);
    if (x.done) cli(["item", "done", String(id), x.done], x.owner);
  }
  for (const [tag, color] of Object.entries(TAG_COLORS)) cli(["tag", "color", tag, color]);
  const day = (d: number) => new Date(NOW + d * DAY).toISOString().slice(0, 10);
  const SECRETS: string[][] = [
    ["MAPS_TILE_TOKEN", "api-key", "radar and map tiles", "tile-server dashboard → env MAPS_TILE_TOKEN", "build-1", "skyline-web, radar-maps", day(-170), day(9), "expiring"],
    ["WEATHER_DATA_KEY", "api-key", "station observations feed", "password manager: Weather data", "build-mac", "forecast-api", day(-60), day(305), "ok"],
    ["APNS_AUTH_KEY", "keychain-item", "iOS push notifications", "keychain: skyline-apns", "build-mac", "push-alerts", day(-200), day(165), "ok"],
    ["FCM_SERVICE_ACCOUNT", "api-key", "Android push notifications", "CI secret FCM_SERVICE_ACCOUNT", "ci", "push-alerts", day(-400), day(-3), "expired"],
    ["GITHUB_DEPLOY_TOKEN", "repo-secret", "deploys from CI", "repo settings → secrets", "ci", "deploy workflow", day(-30), day(60), "ok"],
    ["NPM_PUBLISH_TOKEN", "npm-token", "publishing the widgets package", "CI secret NPM_PUBLISH_TOKEN", "ci", "skyline-widgets", day(-90), "", "ok"],
    ["deploy@build-hosts", "ssh-key", "ssh to the build hosts", "ssh-agent: skyline-deploy", "build-mac", "fleet, rsync", day(-300), "", "unknown"],
  ];
  for (const [name, kind, purpose, location, machine, usedBy, created, expires, status] of SECRETS)
    cli(["secret", "add", name, "--kind", kind, "--purpose", purpose, "--location", location, "--machine", machine, "--used-by", usedBy,
      "--created", created, ...(expires ? ["--expires", expires] : []), "--status", status, "--owner", "skyline-team"]);
  return { env, cli, ids };
}

export async function startDemo(dir = DEFAULT_DIR, port = 4797) {
  const { env, cli, ids } = seed(dir, port);
  const server = Bun.spawn(["bun", `${ROOT}/cli.ts`, "serve"], { env, stdout: "ignore", stderr: "inherit" });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${url}/api/state`)).status < 500) break; } catch {}
    await Bun.sleep(150);
  }
  // Second pane sync without docs-site: it shows as exited (seen in the last day, gone now).
  await Bun.sleep(600);
  writeTree(dir, PANES.filter((p) => !p.exits));
  await fetch(`${url}/api/import`, { method: "POST", headers: { "x-chaos-demo": "1" } }).catch(() => {});
  return { url, env, cli, ids, server, stop: () => server.kill() };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith("--")) ?? DEFAULT_DIR;
  if (args.includes("--serve")) {
    const d = await startDemo(dir);
    console.log(`demo board at ${d.url} (data in ${dir}); Ctrl-C stops`);
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { d.stop(); process.exit(0); });
    await new Promise(() => {});
  } else {
    const { env } = seed(dir);
    console.log(`seeded ${dir}. Serve it with:\n  ${Object.entries(env).filter(([k]) => k !== "PATH").map(([k, v]) => `${k}=${v}`).join(" ")} PATH=${dir}/bin:$PATH bun cli.ts serve`);
  }
}
