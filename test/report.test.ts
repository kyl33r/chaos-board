// Item reports and the item's details: an append-only log agents write to their own item; show (and the
// drawer) return the reports newest first, the brief / linked doc / handoff note inline (only files in the
// data or handoff folder), and PR / MR state for a GitHub or GitLab link.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { setSetting } from "../settings";

const dir = mkdtempSync(`${tmpdir()}/chaos-report-`);
const prev = process.env.CHAOS_DATA_DIR;
process.env.CHAOS_DATA_DIR = `${dir}/data`;
mkdirSync(`${dir}/data/review`, { recursive: true });
mkdirSync(`${dir}/data/.prs-cache`, { recursive: true });
mkdirSync(`${dir}/handoffs`);
mkdirSync(`${dir}/elsewhere`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); if (prev === undefined) delete process.env.CHAOS_DATA_DIR; else process.env.CHAOS_DATA_DIR = prev; });
const agent: Ctx = { actor: "cli:builder", role: "agent", reason: "test" };

test("agents append reports to their item; show lists them newest first with the pane; text is redacted; nothing edits them", async () => {
  const id = ((await call(db, "item.add", { table: "Work", title: "ship it", owner: "builder" }, UI)) as any).item.id;
  await call(db, "item.report", { id, text: "pushed the fix; CI running" }, agent);
  await call(db, "item.report", { id, text: "blocked: token GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 expired", link: "https://example.com/run/1" }, agent);
  const d = (await call(db, "show", { id }, UI)) as any;
  expect(d.reports.map((r: any) => r.pane)).toEqual(["builder", "builder"]);
  expect(d.reports[0].text).toMatch(/^blocked: token GITHUB_TOKEN=\[redacted\]/);
  expect(d.reports[0].link).toBe("https://example.com/run/1");
  expect(d.reports[1].text).toBe("pushed the fix; CI running");
  await expect(call(db, "item.report", { id, text: "  " }, agent)).rejects.toThrow(/needs text/);
  await expect(call(db, "item.report", { id, text: "x", link: "javascript:alert(1)" }, agent)).rejects.toThrow(/URL or a file path/);
  expect(Object.keys((await import("../api")).COMMANDS.find((c) => c.name === "item.report")!.props)).not.toContain("delete");
});

test("show inlines the brief and the handoff note (from the data and handoff folders only), and a PR link's state", async () => {
  writeFileSync(`${dir}/data/review/plan.md`, "# Plan\n\n- step one\n");
  writeFileSync(`${dir}/handoffs/2026-12-10-builder.md`, "## Handoff\nwhere I stopped\n");
  writeFileSync(`${dir}/elsewhere/secret.md`, "never shown");
  setSetting(db, UI, "panes.handoff_dir", `${dir}/handoffs`);
  const link = "https://example.com/group/repo/-/merge_requests/42";
  writeFileSync(`${dir}/data/.prs-cache/x.tsv`, `!42\t${link}\trepo\tFix it\tready\tsuccess\n`);
  const id = ((await call(db, "item.add", { table: "Work", title: "with docs", owner: "builder", note: "review/plan.md · see the plan", link }, UI)) as any).item.id;
  const d = (await call(db, "show", { id }, UI)) as any;
  expect(d.docs.map((x: any) => [x.kind, x.path.split("/").pop()])).toEqual([["brief", "plan.md"], ["handoff", "2026-12-10-builder.md"]]);
  expect(d.docs[0].text).toContain("- step one");
  expect(d.pr).toMatchObject({ ref: "!42", state: "ready", pipeline: "success" });
  const other = ((await call(db, "item.add", { table: "Work", title: "outside", link: `${dir}/elsewhere/secret.md` }, UI)) as any).item.id;
  expect(((await call(db, "show", { id: other }, UI)) as any).docs).toEqual([]); // outside the allowed folders: never read
});
