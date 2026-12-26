# Plugins

A plugin is a tool outside the board that the board reads through a versioned contract. It holds only the
permissions the owner granted at a terminal. The board works fully with none.

fleetq is the first plugin and, for now, the only one. It is an executor: the board reads its jobs and queues
through the `executor/v1` read subset (`contracts/executor-v1.schema.json`, with fixtures beside it). fleetq
has no manifest of its own yet, so the board carries it (`BUILTIN` in `plugins.ts`).

| Command | Who | What |
| --- | --- | --- |
| `chaos plugin list [--json]` | anyone | installed or not, version, contract, what it asks for, what is granted, the line to grant |
| `chaos plugin grant fleetq jobs.read queues.read [--expires 30d]` | the owner, at a terminal | grants those permissions for 1 to 90 days |
| `chaos plugin grants [--json]` | anyone | every grant, and why one no longer counts |
| `chaos plugin revoke <n>` | anyone | stops the plugin's reads at once |

A grant binds to the manifest's digest, the fleetq binary's digest and its journal row. It stops counting when
it expires or is revoked, when fleetq is replaced, when the manifest changes, or when the row is edited outside
the board.

Without `jobs.read`, Jobs, Spend and the run record show only the board's own runs, and no fleetq job ends a
run. `queues.read` adds the queue strip. While fleetq is installed but not granted, Needs You has one row
with the line to type, and the row closes on the grant.

`executor-fleetq.ts` is the one module that runs fleetq for these reads. The Resources, storage and compute
reads still call fleetq themselves until phase 5 of the fleet plan.
