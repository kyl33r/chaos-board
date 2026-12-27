// Cleanup (Settings, docs/layout.md "Settings → Cleanup"): the agents' pending requests that only the owner
// applies, each with the exact line to type: storage clean requests (storage-clean.ts) and focus close requests
// (focus-close.ts). Plus one line of disk per machine, linking to Machines → Storage. Read-only.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { pendingRequests } from "./focus-close";
import { cleanTitle, expiryNote, pendingCleans } from "./storage-clean";
import { pendingRequests as pendingResourceRequests } from "./resource-kinds";
import { storageByHost } from "./storage";
import { pendingCleans as pendingMediaCleans } from "./media";

export interface Pending { kind: "storage-clean" | "resource" | "focus-close" | "media"; id: number; title: string; by: string; reason: string; at: number; expired: boolean; apply: string; review: string; expiry?: string | null }

export function cleanupView(db: Database, now = Math.floor(Date.now() / 1000)) {
  const pending: Pending[] = [
    ...pendingCleans(db, now).map((r) => ({ kind: "storage-clean" as const, id: r.id, title: cleanTitle(r), by: r.by, reason: r.reason, at: r.at, expired: r.expired,
      apply: `board storage clean --request ${r.id} --apply`, review: "/fleet/resources?res=storage", expiry: expiryNote(r, now) })),
    ...pendingResourceRequests(db, now).filter((r) => r.verb === "allocate").map((r) => ({ kind: "resource" as const, id: r.id, title: r.title, by: r.by, reason: r.reason, at: r.at, expired: r.expired,
      apply: r.apply, review: `/fleet/resources?res=${r.kind}` })),
    ...pendingMediaCleans(db, now).map((r) => ({ kind: "media" as const, id: r.id, title: `Remove ${r.plan.files.length} attachment${r.plan.files.length === 1 ? "" : "s"} older than ${r.plan.older_than_d} d`, by: r.by, reason: r.reason, at: r.at, expired: r.expired,
      apply: `board media clean --request ${r.id} --apply`, review: "/system/ledger#ledger-media" })),
    ...pendingRequests(db, now).map((r) => ({ kind: "focus-close" as const, id: r.id, title: `Close ${r.title}: ${r.items} items`, by: r.by, reason: r.reason, at: r.at, expired: r.expired,
      apply: `board focus close ${r.tag} --request ${r.id} --apply`, review: `/work/goals?close=${encodeURIComponent(r.tag)}&request=${r.id}` })),
  ].sort((a, b) => a.at - b.at);
  const disk = Object.entries(storageByHost(db, now * 1000)).map(([host, s]) => ({
    host, level: s.level, free: s.main?.free ?? null, total: s.main?.total ?? null, free_pct: s.main?.free_pct ?? null, full_in_s: s.trend.full_in_s,
  })).sort((a, b) => (a.free_pct ?? 100) - (b.free_pct ?? 100));
  return { pending, disk };
}

const gb = (b: number | null) => (b == null ? "?" : `${(b / 2 ** 30).toFixed(0)} GB`);
export const COMMANDS: Command[] = [
  {
    name: "cleanup", tool: "cleanup",
    summary: "The pending storage clean and focus close requests, each with the owner's exact apply line, and one line of disk per machine (free, %, time to full). Read-only; applying stays the owner's.",
    props: {},
    run: (db) => {
      const v = cleanupView(db);
      const lines = [
        v.pending.length ? `${v.pending.length} request${v.pending.length === 1 ? "" : "s"} waiting on the owner:` : "no cleanup requests waiting",
        ...v.pending.map((p) => `  ${p.kind} ${p.id}: ${p.title}${p.expiry ? ` (${p.expiry})` : p.expired ? " (expired)" : ""} · from ${p.by}\n    apply: ${p.apply}`),
        "disk:", ...v.disk.map((d) => `  ${d.host}: ${gb(d.free)} free of ${gb(d.total)} (${d.free_pct ?? "?"}%) ${d.level}`),
      ];
      return { ...v, compact: lines.join("\n") };
    },
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/cleanup") return null;
  return Response.json(cleanupView(db));
}
