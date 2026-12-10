// Last line of defence for the media: rewrites API responses so the only machine facts on screen are
// the demo's. The demo already runs on a fake HOME, Claude dir, cmux and fleetq; what is left is what
// Node reads from the OS (the hostname, load, memory), which the Compute page shows for the coordinator.
import { hostname, homedir, userInfo } from "node:os";
import type { Page } from "./cdp";


const HOST = hostname().split(".")[0];
const USER = userInfo().username;
const HOME = homedir();
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Real names → demo names, in any text. */
export function scrubText(t: string): string {
  return t.replaceAll(HOME, "~").replace(new RegExp(`\\b${esc(HOST)}\\b`, "g"), "build-mac").replace(new RegExp(`\\b${esc(USER)}\\b`, "g"), "demo");
}

/** The coordinator row on /api/compute: a fixed, plausible machine. */
function computeFix(body: string): string {
  const j = JSON.parse(body);
  const c = j.hosts?.find((h: any) => h.role === "coordinator");
  if (c) {
    c.name = "build-mac";
    c.load = { l1: 4.2, l5: 3.8, l15: 3.1, cores: 12 };
    c.memory = { ...c.memory, free_bytes: 11 * 2 ** 30, available_bytes: 11 * 2 ** 30, physical_bytes: 32 * 2 ** 30 };
    c.disk = { ...c.disk, free_bytes: 212 * 2 ** 30, needs_disk: false };
    c.alerts = [];
  }
  j.alerts = (j.alerts ?? []).filter((a: any) => a.host !== c?.name && a.host !== HOST);
  return scrubText(JSON.stringify(j));
}

/** One API response, rewritten (also reel's `rewrite` hook for the demo video). */
export default function rewrite(path: string, body: string): string {
  return path === "/api/compute" ? computeFix(body) : scrubText(body);
}

export async function scrub(p: Page) {
  await p.rewrite("*/api/*", rewrite);
}

/** Throws if real names show up in the page's visible text. */
export async function assertClean(p: Page, where: string) {
  const text: string = await p.eval("document.body.innerText + ' ' + document.title");
  const hits = [HOST, USER, HOME].filter((s) => s && text.includes(s));
  if (hits.length) throw new Error(`${where}: real machine names on screen (${hits.length} hit${hits.length > 1 ? "s" : ""})`);
}
