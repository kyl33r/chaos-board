// First run: an empty board gets one table (DEFAULTS.firstTable) and nothing else.
// Idempotent: does nothing once any table besides Inbox exists, or any item does.
import type { Database } from "bun:sqlite";
import { ops, INBOX, type Ctx } from "./store";
import { DEFAULTS } from "./defaults";

const INIT: Ctx = { actor: "init", role: "owner" };

export function seedIfEmpty(db: Database) {
  const tables = db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM tables WHERE name != ?").get(INBOX)!.n;
  const items = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM items").get()!.n;
  if (tables || items) return false;
  ops.tableNew(db, INIT, DEFAULTS.firstTable);
  return true;
}
