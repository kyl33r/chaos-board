# Plugins

A plugin is a tool outside the board that the board reads through a versioned contract. It holds only the
permissions the owner granted at a terminal. The board works fully with none.

fleetq is the first plugin. It is an executor: the board reads its jobs and queues through the `executor/v1`
read subset (`contracts/executor-v1.schema.json`, with fixtures beside it). tailscale is the second, a network:
the board reads its devices (`status`) and names a request's device (`whois`) through the `network/v1` read
subset (`contracts/network-v1.schema.json`), for the Fleet page's devices and the board on the tailnet
(docs/network.md). Neither ships a manifest of its own yet, so the board carries both (`BUILTIN` in
`plugins.ts`).

| Command | Who | What |
| --- | --- | --- |
| `chaos plugin list [--json]` | anyone | installed or not, version, contract, what it asks for, what is granted, the line to grant |
| `chaos plugin grant fleetq jobs.read queues.read [--expires 30d]` | the owner, at a terminal | grants those permissions for 1 to 90 days |
| `chaos plugin grant tailscale devices.read peers.whois` | the owner, at a terminal | the same, for tailscale |
| `chaos plugin grants [--json]` | anyone | every grant, and why one no longer counts |
| `chaos plugin revoke <n>` | anyone | stops the plugin's reads at once |

A grant binds to the manifest's digest, the plugin binary's digest and its journal row. It stops counting when
it expires or is revoked, when the binary is replaced (an upgrade), when the manifest changes, or when the row
is edited outside the board.

Without `jobs.read`, Jobs, Spend and the run record show only the board's own runs, and no fleetq job ends a
run. `queues.read` adds the queue strip. While fleetq is installed but not granted, Needs You has one row
with the line to type, and the row closes on the grant.

`executor-fleetq.ts` is the one module that runs fleetq for these reads. The Resources, storage and compute
reads still call fleetq themselves until phase 5 of the fleet plan.

Without `devices.read` the Fleet page has no devices; without both tailscale permissions every tailnet request
gets 503. Needs You asks for the tailscale grant only once a device is allowed.
