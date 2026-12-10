// Resource strip: fleetq runners per host (`fleetq --json queues`) and, optionally, status lines
// from a configured status file (config statusFile + statusLines). Both read-only; the caller caches.
import { readFileSync } from "node:fs";
import { CONFIG } from "./config";

export interface Resources {
  hosts: { name: string; active: number; runners: number; queued: number; load: number | null; cores: number | null }[];
  status: { lines: { label: string; text: string }[]; at: number | null };
  at: number;
}

async function fleetq(): Promise<Resources["hosts"]> {
  const p = Bun.spawn(["fleetq", "--json", "queues"], { stdout: "pipe", stderr: "ignore" });
  const t = setTimeout(() => p.kill(), 10_000);
  try {
    const q = JSON.parse(await new Response(p.stdout).text());
    return (q.hosts ?? []).map((h: any) => ({
      name: h.name,
      active: h.active ?? 0,
      runners: h.runners ?? 0,
      queued: h.queued_here ?? 0,
      load: h.facts?.load1 ?? null,
      cores: h.facts?.cores ?? null,
    }));
  } catch {
    return [];
  } finally {
    clearTimeout(t);
  }
}

function statusLines(): Resources["status"] {
  if (!CONFIG.statusFile || !CONFIG.statusLines.length) return { lines: [], at: null };
  const f = `${CONFIG.dataDir}/${CONFIG.statusFile}`;
  let md = "";
  let at: number | null = null;
  try {
    md = readFileSync(f, "utf8");
    at = Math.floor(Bun.file(f).lastModified / 1000);
  } catch {}
  const lines = CONFIG.statusLines
    .map(({ label, pattern }) => ({ label, text: new RegExp(pattern, "m").exec(md)?.[1]?.trim() ?? "" }))
    .filter((l) => l.text);
  return { lines, at };
}

export async function resources(): Promise<Resources> {
  return { hosts: await fleetq(), status: statusLines(), at: Date.now() };
}
