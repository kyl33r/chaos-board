// Schedules page (page 6): every scheduled task the board can see, read-only. Sources are rows in
// schedule_sources (kinds in SOURCE_KINDS), discovered on request (the page while it's open, or the CLI)
// and cached for compute.probe_ttl_s per source. Nothing runs in the background.
//   host    this Mac ("local") or a Compute host over ssh: launchd agents with a calendar or interval
//           and crontab on macOS; systemd --user timers and crontab on Linux. One script, read on stdin.
//   gitlab  one project's pipeline schedules through glab (host/group/project).
//   manual  `chaos schedule add`, for what can't be discovered (a cloud routine).
// Besides timed jobs, a host lists its always-on services (launchd KeepAlive agents, enabled systemd --user
// services): type "service". Each row says whether it is the system's or ours (origin) and who made it
// (creator), and flags what's dormant (no run in schedules.dormant_d days) or new since its source was
// first read and not yet reviewed. An agent never adds a schedule: `schedule add` from an agent is a
// request the owner applies (`schedule apply <id>`).
// Secret values are never read: launchd plists are read key by key (never EnvironmentVariables), cron
// lines are cut to their schedule, the program's name and env var names, and GitLab schedules come from
// the list and pipelines endpoints, which don't carry variables.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { CONFIG } from "./config";
import { BoardError, cacheGet, cachePut, INBOX, logEvent, ops, type Ctx } from "./store";
import { transition } from "./lifecycle";
import { getSetting } from "./settings";
import { FILTER_PROPS, fromFlags, keep } from "./filter";
import { hostArgv, reach, RECONNECTED } from "./compute";
import * as probes from "./probes";
import { SERVICE_NAMES } from "./service";

// ---- the shape (the `chaos schedules --json` contract) ----

export type Source = "launchd" | "cron" | "systemd" | "gitlab" | "manual";
export type Result = "ok" | "failed" | "never" | "unknown";
/** system: the OS's or an app vendor's; ours: added through the board, a source we configured, or a name in schedules.ours; other: neither. */
export type Origin = "system" | "ours" | "other";

export interface Schedule {
  key: string; // stable: source:where:name
  id: number | null; // manual entries only (chaos schedule rm <id>)
  source: Source;
  type: "schedule" | "service"; // a service is always on (launchd KeepAlive, an enabled systemd --user service)
  origin: Origin;
  creator: string; // who made it, when the board knows: the owner or agent that added it, a GitLab owner
  first_seen: number | null; // when the board first listed it
  reviewed: boolean; // the owner labelled it, or it was there when its source was first read
  name: string;
  where: string; // "this Mac", a host name, or a GitLab project
  spec: string; // a cron expression, "every 300s", or "calendar …" (systemd)
  words: string; // "daily 19:00 UTC (03:00 local)"
  next_at: number | null;
  last_at: number | null;
  last: Result;
  enabled: boolean | null; // null: unknown
  owner: string;
  note: string;
  log: string; // a log file on that host
  link: string; // a page with its runs
}

export interface SourceOut { id: number; kind: "host" | "gitlab"; target: string; enabled: boolean; ok: boolean; error: string | null; at: number | null; count: number }

// ---- cron: parse, next run, words ----

const MACROS: Record<string, string> = { "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@weekly": "0 0 * * 0", "@monthly": "0 0 1 * *", "@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *" };
const NAMES: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12, sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

export interface Cron { f: Set<number>[]; star: boolean[] }

/** A five-field cron expression (or @daily and the like) → its sets; null when it isn't one. */
export function parseCron(expr: string): Cron | null {
  const parts = (MACROS[expr.trim()] ?? expr).trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const f: Set<number>[] = [];
  for (let i = 0; i < 5; i++) {
    const [lo, hi] = RANGES[i];
    const set = new Set<number>();
    for (const term of parts[i].split(",")) {
      const m = /^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d+))?$/i.exec(term);
      if (!m) return null;
      const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : NAMES[s.toLowerCase()] ?? NaN);
      const [a, b] = m[1] === "*" ? [lo, hi] : m[1].includes("-") ? m[1].split("-").map(num) : [num(m[1]), m[2] ? hi : num(m[1])];
      const step = m[2] ? Number(m[2]) : 1;
      if (![a, b, step].every(Number.isFinite) || a < lo || b > hi || a > b || step < 1) return null;
      for (let v = a; v <= b; v += step) set.add(i === 4 && v === 7 ? 0 : v);
    }
    f.push(set);
  }
  return { f, star: parts.map((p) => p === "*" || p.startsWith("*/")) };
}

/** The next run after `from` (epoch s) for a cron expression read in a fixed UTC offset (minutes). */
export function nextRun(expr: string, from: number, offsetMin: number): number | null {
  const c = parseCron(expr);
  if (!c) return null;
  const [mins, hours, dom, mon, dow] = c.f;
  const base = new Date((from + offsetMin * 60) * 1000); // wall-clock time on that host, read through UTC getters
  const day0 = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate());
  for (let d = 0; d <= 366; d++) {
    const day = new Date(day0 + d * 86_400_000);
    if (!mon.has(day.getUTCMonth() + 1)) continue;
    const domOk = dom.has(day.getUTCDate()), dowOk = dow.has(day.getUTCDay());
    // cron: when both day fields are restricted, either one matching is enough
    if (!(c.star[2] && c.star[4] ? true : c.star[2] ? dowOk : c.star[4] ? domOk : domOk || dowOk)) continue;
    for (const h of [...hours].sort((a, b) => a - b))
      for (const m of [...mins].sort((a, b) => a - b)) {
        const t = (day.getTime() + (h * 60 + m) * 60_000) / 1000 - offsetMin * 60;
        if (t > from) return t;
      }
  }
  return null;
}

const hhmm = (h: number, m: number) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
const list = (s: Set<number>) => [...s].sort((a, b) => a - b);

/** A cron expression in words: "every 30 min", "hourly at :05", "daily 19:00", "weekly Mon, Fri 09:30". */
export function cronWords(expr: string): string {
  const e = expr.trim();
  if (e === "@reboot") return "at boot";
  const c = parseCron(e);
  if (!c) return `cron ${e}`;
  const parts = (MACROS[e] ?? e).split(/\s+/);
  const [mins, hours, dom, , dow] = c.f;
  const step = (p: string) => /^\*\/(\d+)$/.exec(p)?.[1];
  if (parts.slice(1).every((p) => p === "*")) {
    if (parts[0] === "*") return "every minute";
    if (step(parts[0])) return `every ${step(parts[0])} min`;
    return `hourly at ${list(mins).map((m) => `:${String(m).padStart(2, "0")}`).join(", ")}`;
  }
  if (parts.slice(2).every((p) => p === "*") && step(parts[1]) && mins.size === 1) return `every ${step(parts[1])} h at :${String(list(mins)[0]).padStart(2, "0")}`;
  if (c.star[1] || c.star[0] || hours.size * mins.size > 4 || parts[3] !== "*") return `cron ${e}`;
  const times = list(hours).flatMap((h) => list(mins).map((m) => hhmm(h, m))).join(", ");
  if (c.star[2] && c.star[4]) return `daily ${times}`;
  if (c.star[2]) {
    const d = list(dow);
    return `${d.join() === "1,2,3,4,5" ? "weekdays" : `weekly ${d.map((x) => DAYS[x]).join(", ")}`} ${times}`;
  }
  if (c.star[4]) return `monthly on day ${list(dom).join(", ")} ${times}`;
  return `cron ${e}`;
}

const pad = (n: number) => String(n).padStart(2, "0");
const fmtOffset = (min: number) => `${min < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(min) / 60))}${pad(Math.abs(min) % 60)}`;
export const localOffset = (at = Date.now()) => -new Date(at).getTimezoneOffset();

/** The words with where they're read: the zone when it isn't this Mac's, plus the next run in local time. */
export function inWords(expr: string, zoneLabel: string | null, offsetMin: number, next: number | null, localMin = localOffset()): string {
  const w = cronWords(expr);
  if (offsetMin === localMin || /^(every|at boot)/.test(w)) return w;
  const loc = next == null ? "" : (() => { const d = new Date((next + localMin * 60) * 1000); return ` (${/^(weekly|weekdays|monthly)/.test(w) ? `${DAYS[d.getUTCDay()]} ` : ""}${hhmm(d.getUTCHours(), d.getUTCMinutes())} local)`; })();
  return `${w} ${zoneLabel ?? fmtOffset(offsetMin)}${loc}`;
}

/** A zone's offset in minutes at a moment (IANA names and "UTC"). */
export function zoneOffset(zone: string, at = Date.now()): number {
  try {
    const p = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" }).formatToParts(new Date(at)).find((x) => x.type === "timeZoneName")?.value ?? "GMT";
    const m = /GMT([+-])(\d{2}):?(\d{2})?/.exec(p);
    return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0)) : 0;
  } catch {
    return 0;
  }
}

/** launchd's StartCalendarInterval (one dict or a list) → cron expressions (a missing key is every value). */
export function calendarToCron(cal: unknown): string[] {
  const one = (d: Record<string, number>) => `${d.Minute ?? "*"} ${d.Hour ?? "*"} ${d.Day ?? "*"} ${d.Month ?? "*"} ${d.Weekday ?? "*"}`;
  return (Array.isArray(cal) ? cal : cal && typeof cal === "object" ? [cal] : []).map((d) => one(d as Record<string, number>));
}

/** The common systemd OnCalendar forms (daily, *-*-* HH:MM[:SS], Mon..Fri HH:MM) → cron; null for the rest. */
export function systemdToCron(cal: string): string | null {
  const c = cal.trim();
  if (/^(daily|midnight)$/.test(c)) return "0 0 * * *";
  if (c === "hourly") return "0 * * * *";
  if (c === "weekly") return "0 0 * * 1";
  const m = /^(?:([A-Za-z]{3}(?:\.\.[A-Za-z]{3}|(?:,[A-Za-z]{3})*)) )?\*-\*-\* (\d{1,2}):(\d{2})(?::00)?$/.exec(c);
  if (!m) return null;
  const dow = m[1] ? m[1].toLowerCase().replace("..", "-") : "*";
  return `${Number(m[3])} ${Number(m[2])} * * ${dow}`;
}

export function intervalWords(s: number): string {
  return s % 86400 === 0 ? `every ${s / 86400} d` : s % 3600 === 0 ? `every ${s / 3600} h` : s % 60 === 0 ? `every ${s / 60} min` : `every ${s} s`;
}

// ---- origin: the system's or ours ----

const UNLABELLED = { type: "schedule" as const, origin: "other" as Origin, creator: "", first_seen: null, reviewed: true };

/** The OS's and well-known app vendors' launchd labels and unit names. */
const SYSTEM_NAMES = /^(com\.apple|com\.google|com\.microsoft|com\.adobe|com\.oracle|com\.docker|com\.dropbox|com\.jetbrains|com\.spotify|com\.valvesoftware|com\.logi|com\.grammarly|com\.openssh|us\.zoom|org\.mozilla|homebrew\.mxcl|org\.gnupg|org\.freedesktop|com\.github\.githubdesktop)\.|^(dbus|pipewire|pipewire-pulse|wireplumber|pulseaudio|gpg-agent|ssh-agent|xdg-[a-z-]+|at-spi-dbus-bus|gnome-[a-z-]+|tracker-[a-z-]+|evolution-[a-z-]+|snap\.[a-z0-9.-]+)$/i;

/** What a discovered row is, by name: ours when it starts with one of schedules.ours, the system's when a vendor's, else other. */
export function originOf(name: string, ours: string[]): Origin {
  if (SERVICE_NAMES.includes(name) || ours.some((p) => p && name.startsWith(p))) return "ours";
  return SYSTEM_NAMES.test(name) ? "system" : "other";
}

// ---- the host script: runs in sh on this Mac or over ssh, read on stdin ----

export const HOST_SCRIPT = String.raw`
echo "OS $(uname -s)"; echo "TZ $(date +%z)"; echo "NOW $(date +%s)"
if [ "$(uname -s)" = Darwin ]; then
  for f in "$HOME"/Library/LaunchAgents/*.plist; do
    [ -f "$f" ] || continue
    x() { plutil -extract "$1" "$2" -o - "$f" 2>/dev/null; }
    l=$(x Label raw) || continue
    c=$(x StartCalendarInterval json); i=$(x StartInterval raw)
    k=$(x KeepAlive raw || { x KeepAlive json >/dev/null && echo dict; })
    p=$(x ProgramArguments.0 raw || x Program raw); o=$(x StandardOutPath raw); [ -z "$o" ] && o=$(x StandardErrorPath raw)
    m=""; [ -n "$o" ] && [ -f "$o" ] && m=$(stat -f %m "$o")
    if [ -z "$c" ] && [ -z "$i" ]; then
      [ -n "$k" ] && [ "$k" != false ] && printf 'SERVICE\t%s\t%s\t%s\t%s\t%s\t%s\n' "$l" "$k" "$(basename "$p" 2>/dev/null)" "$o" "$(x Disabled raw)" "$m"
      continue
    fi
    printf 'LAUNCHD\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$l" "$(printf %s "$c" | tr -d ' \n\t')" "$i" "$(basename "$p" 2>/dev/null)" "$o" "$(x Disabled raw)" "$m"
  done
  launchctl list 2>/dev/null | awk 'NR > 1 { print "LOADED\t" $1 "\t" $2 "\t" $3 }'
else
  for t in $(systemctl --user list-timers --all --no-legend 2>/dev/null | awk '{ for (i = 1; i <= NF; i++) if ($i ~ /\.timer$/) print $i }'); do
    s=$(systemctl --user show -p Unit --value "$t")
    printf 'TIMER\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$t" "$s" \
      "$(systemctl --user show -p NextElapseUSecRealtime --value --timestamp=unix "$t")" \
      "$(systemctl --user show -p LastTriggerUSec --value --timestamp=unix "$t")" \
      "$(systemctl --user show -p Result --value "$s")" \
      "$(systemctl --user show -p TimersCalendar --value "$t" | sed -n 's/.*OnCalendar=\([^;]*\);.*/\1/p' | head -1)" \
      "$(systemctl --user is-active "$t")"
  done
  for u in $(systemctl --user list-unit-files --type=service --state=enabled --no-legend 2>/dev/null | awk '{ print $1 }'); do
    case "$u" in *@.service) continue ;; esac
    printf 'UNIT\t%s\t%s\t%s\t%s\t%s\n' "$u" "$(systemctl --user show -p ActiveState --value "$u")" "$(systemctl --user show -p Restart --value "$u")" \
      "$(systemctl --user show -p ActiveEnterTimestamp --value --timestamp=unix "$u")" "$(systemctl --user show -p Result --value "$u")"
  done
fi
crontab -l 2>/dev/null | awk '
  /^[[:space:]]*(#|$)/ { next }
  /^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=/ { sub(/[[:space:]]*=.*/, ""); gsub(/[[:space:]]/, ""); print "ENV\t" $0; next }
  { if ($1 ~ /^@/) { s = $1; k = 2 } else { s = $1 " " $2 " " $3 " " $4 " " $5; k = 6 }
    c = ""
    for (i = k; i <= NF; i++) {
      if ($i ~ /^[A-Za-z_][A-Za-z0-9_]*=/) continue
      if ($i == "cd") { i += 2; continue }
      c = $i; break
    }
    n = split(c, p, "/"); print "CRON\t" s "\t" p[n] }'
`;

/** One host's script output → its schedules (pure: the tests feed it text). */
export function parseHost(text: string, where: string, now = Math.floor(Date.now() / 1000), localMin = localOffset()): Schedule[] {
  const lines = text.split("\n");
  const val = (k: string) => lines.find((l) => l.startsWith(`${k} `))?.slice(k.length + 1).trim() ?? "";
  const tz = val("TZ");
  const off = /^([+-])(\d{2})(\d{2})$/.exec(tz);
  const offsetMin = off ? (off[1] === "-" ? -1 : 1) * (Number(off[2]) * 60 + Number(off[3])) : localMin;
  const label = where === "this Mac" ? null : `${where} time`;
  const loaded = new Map<string, { pid: string; status: string }>();
  for (const l of lines) if (l.startsWith("LOADED\t")) { const [, pid, status, name] = l.split("\t"); loaded.set(name, { pid, status }); }
  const env = lines.filter((l) => l.startsWith("ENV\t")).map((l) => l.slice(4));
  const out: Schedule[] = [];
  let cronN = 0;
  for (const l of lines) {
    const f = l.split("\t");
    if (f[0] === "LAUNCHD") {
      const [, name, cal, interval, prog, logPath, disabled, mtime] = f;
      let crons: string[] = [];
      try { crons = cal ? calendarToCron(JSON.parse(cal)) : []; } catch {}
      const nexts = crons.map((c) => nextRun(c, now, offsetMin)).filter((x): x is number => x != null);
      const next = nexts.length ? Math.min(...nexts) : null;
      const st = loaded.get(name);
      const status = st?.status ?? "";
      const lastAt = mtime ? Number(mtime) : null;
      out.push({
        key: `launchd:${where}:${name}`, id: null, ...UNLABELLED, source: "launchd", name, where,
        spec: crons.length ? crons.join(" | ") : `every ${interval}s`,
        words: crons.length ? crons.map((c) => inWords(c, label, offsetMin, next, localMin)).join("; ") : intervalWords(Number(interval)),
        next_at: next, last_at: lastAt,
        last: st && status !== "0" && status !== "-" ? "failed" : st && st.pid !== "-" ? "ok" : st && lastAt ? "ok" : "unknown",
        enabled: disabled === "true" ? false : !!st,
        owner: "", note: [prog && `runs ${prog}`, st && status !== "0" && status !== "-" ? `last exit ${status}` : "", st ? "" : "not loaded"].filter(Boolean).join(" · "),
        log: logPath ?? "", link: "",
      });
    } else if (f[0] === "TIMER") {
      const [, timer, service, nextUs, lastUs, result, calendar, active] = f;
      const ts = (v: string) => { const m = /@(\d+)/.exec(v); return m ? Number(m[1]) : null; };
      const last = ts(lastUs);
      const cal = calendar.trim();
      const cron = systemdToCron(cal);
      out.push({
        key: `systemd:${where}:${timer}`, id: null, ...UNLABELLED, source: "systemd", name: timer.replace(/\.timer$/, ""), where,
        spec: cal ? `calendar ${cal}` : "timer", words: cron ? inWords(cron, label, offsetMin, ts(nextUs), localMin) : cal ? `calendar ${cal}` : "timer",
        next_at: ts(nextUs), last_at: last,
        last: last == null ? "never" : result === "success" ? "ok" : result ? "failed" : "unknown",
        enabled: active === "active", owner: "", note: [`runs ${service}`, result && result !== "success" ? `result ${result}` : ""].filter(Boolean).join(" · "), log: "", link: "",
      });
    } else if (f[0] === "SERVICE") {
      const [, name, keep, prog, logPath, disabled, mtime] = f;
      const st = loaded.get(name);
      const running = !!st && st.pid !== "-", exit = st?.status ?? "";
      out.push({
        key: `launchd:${where}:${name}`, id: null, ...UNLABELLED, type: "service", source: "launchd", name, where,
        spec: keep === "true" ? "KeepAlive" : `KeepAlive ${keep}`, words: keep === "true" ? "always on" : "kept alive on conditions",
        next_at: null, last_at: mtime ? Number(mtime) : null,
        last: running ? "ok" : st && exit !== "0" && exit !== "-" ? "failed" : "unknown",
        enabled: disabled === "true" ? false : !!st,
        owner: "", note: [prog && `runs ${prog}`, st ? (running ? `running, pid ${st.pid}` : "not running") : "not loaded", !running && st && exit !== "0" && exit !== "-" ? `last exit ${exit}` : ""].filter(Boolean).join(" · "),
        log: logPath ?? "", link: "",
      });
    } else if (f[0] === "UNIT") {
      const [, unit, active, restart, enteredUs, result] = f;
      const at = /@(\d+)/.exec(enteredUs)?.[1];
      out.push({
        key: `systemd:${where}:${unit}`, id: null, ...UNLABELLED, type: "service", source: "systemd", name: unit.replace(/\.service$/, ""), where,
        spec: `service${restart && restart !== "no" ? `, Restart=${restart}` : ""}`, words: restart === "always" ? "always on" : "on at login",
        next_at: null, last_at: at ? Number(at) : null,
        last: active === "active" ? "ok" : active === "failed" || (result && result !== "success") ? "failed" : "unknown",
        enabled: true, owner: "", note: [active === "active" ? "running" : `${active || "unknown"}`, result && result !== "success" ? `result ${result}` : ""].filter(Boolean).join(" · "), log: "", link: "",
      });
    } else if (f[0] === "CRON") {
      const [, expr, prog] = f;
      const next = expr === "@reboot" ? null : nextRun(expr, now, offsetMin);
      out.push({
        key: `cron:${where}:${++cronN}:${prog}`, id: null, ...UNLABELLED, source: "cron", name: prog || "(command)", where,
        spec: expr, words: inWords(expr, label, offsetMin, next, localMin), next_at: next, last_at: null, last: "unknown", enabled: true,
        owner: "", note: env.length ? `env: ${env.join(", ")}` : "", log: "", link: "",
      });
    }
  }
  return out;
}

// ---- GitLab: pipeline schedules (the list and each schedule's pipelines; neither carries variables) ----

interface GlSchedule { id: number; description: string; cron: string; cron_timezone: string; next_run_at: string | null; active: boolean; ref: string; owner?: { username?: string } }
interface GlPipeline { status: string; created_at: string; web_url: string }

export function parseGitlab(project: string, host: string, list: GlSchedule[], last: Map<number, GlPipeline | null>, localMin = localOffset()): Schedule[] {
  return list.map((s) => {
    const next = s.next_run_at ? Math.floor(Date.parse(s.next_run_at) / 1000) : null;
    const p = last.get(s.id);
    const off = zoneOffset(s.cron_timezone || "UTC");
    return {
      key: `gitlab:${project}:${s.id}`, id: null, ...UNLABELLED, origin: "ours" as Origin, creator: s.owner?.username ?? "", source: "gitlab", name: s.description || `schedule ${s.id}`, where: project,
      spec: s.cron, words: inWords(s.cron, s.cron_timezone || "UTC", off, next, localMin), next_at: s.active ? next : null,
      last_at: p ? Math.floor(Date.parse(p.created_at) / 1000) : null,
      last: p === undefined ? "unknown" : p === null ? "never" : p.status === "success" ? "ok" : ["failed", "canceled"].includes(p.status) ? "failed" : "unknown",
      enabled: s.active, owner: s.owner?.username ?? "", note: [s.ref.replace(/^refs\/heads\//, ""), p && !["success", "failed", "canceled"].includes(p.status) ? `last pipeline ${p.status}` : ""].filter(Boolean).join(" · "),
      log: "", link: p?.web_url ?? `https://${host}/${project}/-/pipeline_schedules`,
    };
  });
}

// ---- running the sources (a seam the tests replace) ----

export type Run = (argv: string[], input: string | null, timeoutMs: number) => Promise<string | null>;

export const deps: { run: Run } = {
  run: async (argv, input, timeoutMs) => {
    let t: ReturnType<typeof setTimeout> | undefined;
    try {
      const p = Bun.spawn(argv, { stdin: input == null ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "ignore" });
      t = setTimeout(() => p.kill(), timeoutMs);
      const out = await new Response(p.stdout).text();
      return (await p.exited) === 0 ? out : null;
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  },
};

interface Found { ok: boolean; error: string | null; at: number; rows: Schedule[]; reconnected?: boolean }

async function discoverHost(target: string, now: number): Promise<Found> {
  const local = target === "local";
  const ssh = CONFIG.hostSsh[target];
  if (!local && (!ssh || !CONFIG.hostProbe?.length)) return { ok: false, error: `no ssh target for ${target} (compute.host_ssh)`, at: now, rows: [] };
  const argv = local ? ["sh", "-s"] : hostArgv(CONFIG.hostProbe!, ssh, "sh -s");
  const { out, reconnected } = await reach(argv, 15_000, (a, ms) => deps.run(a, a === argv ? HOST_SCRIPT : null, ms));
  if (out == null) return { ok: false, error: local ? "the host script failed" : `ssh to ${target} failed`, at: now, rows: [] };
  return { ok: true, error: null, at: now, rows: parseHost(out, local ? "this Mac" : target, now), ...(reconnected ? { reconnected } : {}) };
}

async function discoverGitlab(target: string, now: number): Promise<Found> {
  const m = /^([^/]+)\/(.+)$/.exec(target);
  if (!m) return { ok: false, error: `a GitLab source is host/group/project, got "${target}"`, at: now, rows: [] };
  const [, host, project] = m;
  const base = `projects/${encodeURIComponent(project)}/pipeline_schedules`;
  const api = async <T>(path: string): Promise<T | null> => { const o = await deps.run(["glab", "api", "--hostname", host, path], null, 20_000); try { return o == null ? null : (JSON.parse(o) as T); } catch { return null; } };
  const list = await api<GlSchedule[]>(base);
  if (!list) return { ok: false, error: `glab couldn't list ${project}'s schedules on ${host}`, at: now, rows: [] };
  const pick = ({ status, created_at, web_url }: GlPipeline) => ({ status, created_at, web_url });
  const last = new Map<number, GlPipeline | null>();
  await Promise.all(list.map(async (s) => { const p = await api<GlPipeline[]>(`${base}/${s.id}/pipelines?per_page=1&sort=desc`); last.set(s.id, p == null ? (undefined as unknown as null) : p[0] ? pick(p[0]) : null); }));
  for (const [k, v] of last) if (v === undefined) last.delete(k);
  return { ok: true, error: null, at: now, rows: parseGitlab(project, host, list.map(({ id, description, cron, cron_timezone, next_run_at, active, ref, owner }) => ({ id, description, cron, cron_timezone, next_run_at, active, ref, owner: { username: owner?.username } })), last) };
}

export const SOURCE_KINDS: Record<SourceOut["kind"], { help: string; discover: (target: string, now: number) => Promise<Found> }> = {
  host: { help: '"local" (this Mac) or a Compute host name (compute.host_ssh)', discover: discoverHost },
  gitlab: { help: "host/group/project, e.g. gitlab.com/group/project (read with glab)", discover: discoverGitlab },
};

// ---- storage ----

export function ensureSchema(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS schedule_sources (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, target TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, UNIQUE (kind, target));
    CREATE TABLE IF NOT EXISTS schedules_manual (id INTEGER PRIMARY KEY, name TEXT NOT NULL, where_ TEXT NOT NULL DEFAULT '', cron TEXT NOT NULL,
      tz TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', link TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT (unixepoch()));
    CREATE TABLE IF NOT EXISTS schedule_seen (key TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, baseline INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS schedule_labels (key TEXT PRIMARY KEY, origin TEXT NOT NULL, creator TEXT NOT NULL DEFAULT '', by TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS schedule_requests (id INTEGER PRIMARY KEY, name TEXT NOT NULL, where_ TEXT NOT NULL DEFAULT '', cron TEXT NOT NULL, tz TEXT NOT NULL DEFAULT '',
      owner TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', link TEXT NOT NULL DEFAULT '', by TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', done_at INTEGER, done_by TEXT, manual_id INTEGER, item INTEGER)`);
  const cols = (t: string) => new Set(db.query<{ name: string }, []>(`SELECT name FROM pragma_table_info('${t}')`).all().map((c) => c.name));
  if (!cols("schedules_manual").has("creator")) db.exec("ALTER TABLE schedules_manual ADD COLUMN creator TEXT NOT NULL DEFAULT ''");
  if (!cols("schedule_sources").has("first_read_at")) db.exec("ALTER TABLE schedule_sources ADD COLUMN first_read_at INTEGER");
  // This Mac and each Compute host are sources from the start; a removed one stays off (enabled = 0).
  for (const t of ["local", ...Object.keys(CONFIG.hostSsh ?? {})]) db.run("INSERT OR IGNORE INTO schedule_sources (kind, target) VALUES ('host', ?)", [t]);
}

const sourcesOf = (db: Database) => db.query<{ id: number; kind: SourceOut["kind"]; target: string; enabled: number }, []>("SELECT id, kind, target, enabled FROM schedule_sources ORDER BY kind DESC, id").all();

function manualRows(db: Database, now: number, localMin = localOffset()): Schedule[] {
  return db.query<{ id: number; name: string; where_: string; cron: string; tz: string; owner: string; note: string; link: string; creator: string; created_at: number }, []>("SELECT * FROM schedules_manual ORDER BY id").all().map((r) => {
    const off = r.tz ? zoneOffset(r.tz) : localMin;
    const next = nextRun(r.cron, now, off);
    return { key: `manual:${r.id}`, id: r.id, ...UNLABELLED, origin: "ours" as Origin, creator: r.creator, first_seen: r.created_at, source: "manual", name: r.name, where: r.where_, spec: r.cron, words: inWords(r.cron, r.tz || null, off, next, localMin),
      next_at: next, last_at: null, last: "unknown", enabled: true, owner: r.owner, note: r.note, log: "", link: r.link };
  });
}

/** Every schedule, each source discovered at most once per compute.probe_ttl_s (cached in the database). */
export async function listSchedules(db: Database, o: { fresh?: boolean; now?: number } = {}): Promise<{ schedules: Schedule[]; sources: SourceOut[] }> {
  ensureSchema(db);
  const now = o.now ?? Math.floor(Date.now() / 1000);
  const ttl = Math.max(10, Number(CONFIG.probeTtl) || 60);
  const sources = sourcesOf(db);
  const ours = (getSetting(db, "schedules.ours") as string[] | null) ?? [];
  const found = await Promise.all(sources.map(async (s): Promise<Found | null> => {
    if (!s.enabled) return null;
    const key = `sched:${s.kind}:${s.target}`;
    const hit = o.fresh ? null : cacheGet<Found>(key, ttl);
    if (hit) return hit;
    const f = await SOURCE_KINDS[s.kind].discover(s.target, now);
    cachePut(key, f);
    if (s.kind === "host") probes.record({ kind: "schedule", host: s.target === "local" ? probes.here() : s.target, at: now * 1000, ok: f.ok, error: f.error, cadence_s: ttl, why: `on demand, cached ${ttl} s${f.reconnected ? `; ${RECONNECTED}` : ""}`, next_at: null });
    return f;
  }));
  // first seen: what a source shows the first time it's read is the baseline (reviewed); later arrivals are new
  sources.forEach((s, i) => {
    const f = found[i];
    if (!f?.ok) return;
    const first = db.query<{ first_read_at: number | null }, [number]>("SELECT first_read_at FROM schedule_sources WHERE id = ?").get(s.id)?.first_read_at == null;
    if (first) db.run("UPDATE schedule_sources SET first_read_at = ? WHERE id = ?", [now, s.id]);
    for (const r of f.rows) db.run("INSERT OR IGNORE INTO schedule_seen (key, first_seen, baseline) VALUES (?, ?, ?)", [r.key, now, first ? 1 : 0]);
  });
  const seen = new Map(db.query<{ key: string; first_seen: number; baseline: number }, []>("SELECT * FROM schedule_seen").all().map((x) => [x.key, x]));
  const labels = new Map(db.query<{ key: string; origin: Origin; creator: string }, []>("SELECT key, origin, creator FROM schedule_labels").all().map((x) => [x.key, x]));
  const discovered = found.flatMap((f) => f?.rows ?? []).map((r): Schedule => {
    const sn = seen.get(r.key), lb = labels.get(r.key);
    const origin = lb?.origin ?? (r.source === "gitlab" ? r.origin : originOf(r.name, ours));
    const board = SERVICE_NAMES.includes(r.name); // the live board's own service (chaos service): the owner installed it
    return { ...r, origin, creator: lb?.creator || r.creator || (board ? "chaos service" : ""), first_seen: sn?.first_seen ?? null, reviewed: !!lb || !sn || !!sn.baseline || origin === "system" || board, note: board ? ["the live board", r.note].filter(Boolean).join(" · ") : r.note };
  });
  const schedules = [...discovered, ...manualRows(db, now).map((r) => (labels.has(r.key) ? { ...r, origin: labels.get(r.key)!.origin } : r))];
  const rank: Record<Result, number> = { failed: 0, never: 1, unknown: 2, ok: 3 };
  schedules.sort((a, b) => (a.next_at ?? Infinity) - (b.next_at ?? Infinity) || rank[a.last] - rank[b.last] || a.name.localeCompare(b.name));
  return {
    schedules,
    sources: sources.map((s, i) => ({ id: s.id, kind: s.kind, target: s.target, enabled: !!s.enabled, ok: found[i]?.ok ?? false, error: found[i]?.error ?? null, at: found[i]?.at ?? null, count: found[i]?.rows.length ?? 0 })),
  };
}

/**
 * What deserves a look: never ran, failed, paused; a service that isn't running; dormant (on, but no run in
 * schedules.dormant_d days); new (it appeared after its source was first read and nobody has labelled it).
 */
export function flagsOf(s: Schedule, now = Math.floor(Date.now() / 1000), dormantD = 14): string[] {
  const f: string[] = [];
  if (s.last === "never") f.push("never ran");
  if (s.last === "failed") f.push("failed");
  if (s.enabled === false) f.push("inactive");
  if (s.type === "service" && s.enabled !== false && s.last !== "ok" && s.last !== "failed") f.push("not running");
  if (s.type === "schedule" && s.enabled !== false && s.last_at != null && now - s.last_at > dormantD * 86_400) f.push("dormant");
  if (!s.reviewed) f.push("new");
  return f;
}
const withFlags = (db: Database, rows: Schedule[], now = Math.floor(Date.now() / 1000)) => {
  const d = Number(getSetting(db, "schedules.dormant_d") ?? 14);
  return rows.map((s) => ({ ...s, flags: flagsOf(s, now, d) }));
};

// ---- requests: an agent's schedule, applied by the owner ----

const SYSTEM: Ctx = { actor: "schedules", role: "owner" };
export interface ScheduleRequest { id: number; name: string; where_: string; cron: string; tz: string; owner: string; note: string; link: string; by: string; reason: string; at: number; state: "pending" | "applied" | "dropped"; done_at: number | null; done_by: string | null; manual_id: number | null; item: number | null }
export const pendingRequests = (db: Database) => { ensureSchema(db); return db.query<ScheduleRequest, []>("SELECT * FROM schedule_requests WHERE state = 'pending' ORDER BY id").all(); };
const closeAsk = (db: Database, item: number | null, why: string) => {
  const cur = item == null ? null : db.query<{ status: string }, [number]>("SELECT status FROM items WHERE id = ?").get(item);
  if (cur?.status === "open") transition(db, SYSTEM, item!, "done", why);
};

function validCron(a: { cron: string; tz?: string }) {
  if (!parseCron(a.cron) && a.cron !== "@reboot") throw new BoardError(`"${a.cron}" isn't a five-field cron expression`, "invalid", 'e.g. --cron "0 19 * * *"');
  if (a.tz && zoneOffset(a.tz) === 0 && !/^(utc|gmt|etc\/utc)$/i.test(a.tz) && !(() => { try { new Intl.DateTimeFormat("en", { timeZone: a.tz }); return true; } catch { return false; } })())
    throw new BoardError(`unknown time zone "${a.tz}"`, "invalid", "an IANA name, e.g. UTC or Asia/Singapore");
}

// ---- the registry ----

const ownerOnly = (ctx: Ctx, what: string) => {
  if (ctx.role !== "owner") throw new BoardError(`${what} is the owner's: agents and the master read schedules, they don't edit them`, "forbidden", "ask the owner to run it");
};

export const COMMANDS: Command[] = [
  {
    name: "schedules", tool: "schedules",
    summary: "Every scheduled task the board can see, read-only: launchd and crontab on this Mac and the Compute hosts, systemd --user timers on Linux hosts, GitLab pipeline schedules of the configured projects, and manual entries; plus always-on services (launchd KeepAlive, enabled systemd --user services). Each with the schedule in words, next and last run, last result (ok, failed, never, unknown), enabled, origin (system, ours, other), creator, owner, note and flags (never ran, failed, inactive, not running, dormant, new); and the schedules agents asked for. --fresh skips the cache; the shared filter flags apply (text, owner as pane, time).",
    props: { fresh: { type: "boolean", description: "discover again now instead of using the cache (compute.probe_ttl_s)" }, ...FILTER_PROPS },
    run: async (db, a) => {
      const r = await listSchedules(db, { fresh: !!a.fresh });
      const st = fromFlags(a);
      return { ...r, schedules: keep("schedules", withFlags(db, r.schedules), st), requests: pendingRequests(db) };
    },
  },
  {
    name: "schedule.add", write: true,
    summary: "Add a manual schedule, for one the board can't discover (a cloud routine). The owner's is added; an agent's is a request on Approvals that the owner applies (schedule apply <id>).",
    props: { name: { type: "string", description: "what it is" }, where: { type: "string", description: "where it runs" }, cron: { type: "string", description: 'a five-field cron expression, e.g. "0 19 * * *"' },
      tz: { type: "string", description: "the cron's time zone (IANA, e.g. UTC); default this Mac's" }, owner: { type: "string", description: "a pane or a person" }, note: { type: "string", description: "a note" }, link: { type: "string", description: "a page with its runs" } },
    required: ["name", "cron"],
    run: (db, a, ctx) => {
      ensureSchema(db);
      validCron(a);
      const vals = [a.name, a.where ?? "", a.cron, a.tz ?? "", a.owner ?? "", a.note ?? "", a.link ?? ""];
      if (ctx.role !== "owner") {
        const at = Math.floor(Date.now() / 1000);
        const id = Number(db.run("INSERT INTO schedule_requests (name, where_, cron, tz, owner, note, link, by, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [...vals, ctx.actor, ctx.reason ?? "", at]).lastInsertRowid);
        const line = `chaos schedule apply ${id}`;
        const t = db.query("SELECT 1 FROM tables WHERE name = ?").get(CONFIG.importTable) ? CONFIG.importTable : INBOX;
        const item = ops.itemAdd(db, SYSTEM, t, `Schedule asked: ${a.name} (${cronWords(a.cron)})`, { needs_you: 1, owner_runs: 1, source: "auto:schedule", key: `schedule:req:${id}`, ask: line,
          meta: `asked by ${ctx.actor}${ctx.reason ? `: ${ctx.reason}` : ""}\n${a.cron}${a.tz ? ` ${a.tz}` : ""}${a.where ? ` · ${a.where}` : ""}${a.note ? ` · ${a.note}` : ""}\nYou type: ${line} (or chaos schedule drop ${id})` });
        db.run("UPDATE schedule_requests SET item = ? WHERE id = ?", [item, id]);
        logEvent(db, ctx, {}, `schedule requested: ${a.name} (${a.cron}), request ${id}`);
        return { ok: true, requested: true, request: id, item, line };
      }
      const r = db.run("INSERT INTO schedules_manual (name, where_, cron, tz, owner, note, link, creator) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [...vals, ctx.actor]);
      logEvent(db, ctx, {}, `schedule added: ${a.name} (${a.cron})`);
      return { ok: true, id: Number(r.lastInsertRowid) };
    },
  },
  {
    name: "schedule.requests", summary: "Schedules agents asked for, waiting for the owner: each with the line to apply it.",
    props: {},
    run: (db) => ({ requests: pendingRequests(db).map((r) => ({ ...r, line: `chaos schedule apply ${r.id}` })) }),
  },
  {
    name: "schedule.apply", write: true, positional: ["id"],
    summary: "Apply an agent's schedule request: it becomes a manual schedule, created by that agent. Owner only.",
    props: { id: { type: "integer", description: "the request's id (schedule requests)" } },
    required: ["id"],
    run: (db, a, ctx) => {
      ownerOnly(ctx, "applying a schedule request");
      ensureSchema(db);
      const q = db.query<ScheduleRequest, [number]>("SELECT * FROM schedule_requests WHERE id = ?").get(Number(a.id));
      if (!q) throw new BoardError(`no schedule request ${a.id}`, "not_found", "chaos schedule requests");
      if (q.state !== "pending") throw new BoardError(`request ${a.id} is already ${q.state}`, "conflict", "chaos schedule requests");
      const id = Number(db.run("INSERT INTO schedules_manual (name, where_, cron, tz, owner, note, link, creator) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [q.name, q.where_, q.cron, q.tz, q.owner, q.note, q.link, q.by]).lastInsertRowid);
      db.run("UPDATE schedule_requests SET state = 'applied', done_at = unixepoch(), done_by = ?, manual_id = ? WHERE id = ?", [ctx.actor, id, q.id]);
      closeAsk(db, q.item, `applied as schedule ${id}`);
      logEvent(db, ctx, {}, `schedule request ${q.id} applied: ${q.name} (${q.cron}), asked by ${q.by}`);
      return { ok: true, id };
    },
  },
  {
    name: "schedule.drop", write: true, positional: ["id"],
    summary: "Drop a schedule request: the owner, or the agent that asked.",
    props: { id: { type: "integer", description: "the request's id" } },
    required: ["id"],
    run: (db, a, ctx) => {
      ensureSchema(db);
      const q = db.query<ScheduleRequest, [number]>("SELECT * FROM schedule_requests WHERE id = ? AND state = 'pending'").get(Number(a.id));
      if (!q) throw new BoardError(`no pending schedule request ${a.id}`, "not_found", "chaos schedule requests");
      if (ctx.role !== "owner" && ctx.actor !== q.by) throw new BoardError(`request ${a.id} is ${q.by}'s: only they or the owner drop it`, "forbidden", "chaos schedule requests");
      db.run("UPDATE schedule_requests SET state = 'dropped', done_at = unixepoch(), done_by = ? WHERE id = ?", [ctx.actor, q.id]);
      closeAsk(db, q.item, `dropped by ${ctx.actor}`);
      logEvent(db, ctx, {}, `schedule request ${q.id} dropped`);
      return { ok: true };
    },
  },
  {
    name: "schedule.label", write: true, positional: ["key", "origin"],
    summary: "Say what a schedule is: ours or system (clears its new flag), optionally who made it. Owner only.",
    props: { key: { type: "string", description: "the schedule's key (schedules --json shows it)" }, origin: { type: "string", enum: ["ours", "system", "other"], description: "ours, system or other" }, creator: { type: "string", description: "who made it" } },
    required: ["key", "origin"],
    run: (db, a, ctx) => {
      ownerOnly(ctx, "labelling a schedule");
      ensureSchema(db);
      db.run("INSERT INTO schedule_labels (key, origin, creator, by, at) VALUES (?, ?, ?, ?, unixepoch()) ON CONFLICT (key) DO UPDATE SET origin = excluded.origin, creator = excluded.creator, by = excluded.by, at = excluded.at", [a.key, a.origin, a.creator ?? "", ctx.actor]);
      logEvent(db, ctx, {}, `schedule ${a.key} labelled ${a.origin}`);
      return { ok: true };
    },
  },
  {
    name: "schedule.rm", write: true, positional: ["id"],
    summary: "Remove a manual schedule by id (discovered ones can't be edited here). Owner only.",
    props: { id: { type: "integer", description: "the manual schedule's id (chaos schedules --json shows it)" } },
    required: ["id"],
    run: (db, a, ctx) => {
      ownerOnly(ctx, "removing a schedule");
      ensureSchema(db);
      const row = db.query<{ name: string }, [number]>("SELECT name FROM schedules_manual WHERE id = ?").get(Number(a.id));
      if (!row) throw new BoardError(`no manual schedule ${a.id}`, "not_found", "chaos schedules --json lists the manual ones with their id");
      db.run("DELETE FROM schedules_manual WHERE id = ?", [Number(a.id)]);
      logEvent(db, ctx, {}, `schedule removed: ${row.name}`);
      return { ok: true };
    },
  },
  {
    name: "schedule.sources", summary: "Where schedules are discovered: each source, whether it's on, and its last result.",
    props: {},
    run: async (db) => ({ sources: (await listSchedules(db)).sources }),
  },
  {
    name: "schedule.source.add", write: true, positional: ["kind", "target"],
    summary: `Add a place to discover schedules: host (${SOURCE_KINDS.host.help}) or gitlab (${SOURCE_KINDS.gitlab.help}). Owner only.`,
    props: { kind: { type: "string", enum: Object.keys(SOURCE_KINDS), description: "host or gitlab" }, target: { type: "string", description: "the host, or host/group/project" } },
    required: ["kind", "target"],
    run: (db, a, ctx) => {
      ownerOnly(ctx, "adding a schedule source");
      ensureSchema(db);
      if (a.kind === "gitlab" && !/^[^/\s]+\/[^\s]+\/[^\s]+$/.test(a.target)) throw new BoardError(`a GitLab source is host/group/project, got "${a.target}"`, "invalid", "e.g. gitlab.com/group/project");
      db.run("INSERT INTO schedule_sources (kind, target) VALUES (?, ?) ON CONFLICT (kind, target) DO UPDATE SET enabled = 1", [a.kind, a.target]);
      logEvent(db, ctx, {}, `schedule source added: ${a.kind} ${a.target}`);
      return { ok: true };
    },
  },
  {
    name: "schedule.source.rm", write: true, positional: ["kind", "target"],
    summary: "Stop discovering schedules from a source (it stays listed as off). Owner only.",
    props: { kind: { type: "string", enum: Object.keys(SOURCE_KINDS), description: "host or gitlab" }, target: { type: "string", description: "the host, or host/group/project" } },
    required: ["kind", "target"],
    run: (db, a, ctx) => {
      ownerOnly(ctx, "removing a schedule source");
      ensureSchema(db);
      if (!db.run("UPDATE schedule_sources SET enabled = 0 WHERE kind = ? AND target = ?", [a.kind, a.target]).changes) throw new BoardError(`no ${a.kind} source "${a.target}"`, "not_found", "chaos schedule sources");
      logEvent(db, ctx, {}, `schedule source off: ${a.kind} ${a.target}`);
      return { ok: true };
    },
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/schedules") return null;
  const r = await listSchedules(db, { fresh: url.searchParams.get("fresh") === "1" });
  return Response.json({ ...r, schedules: withFlags(db, r.schedules), requests: pendingRequests(db), local_offset: localOffset() });
}
