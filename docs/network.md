# The board on the tailnet

`chaos network serve on` puts the board on the owner's Tailscale network (tailnet), over HTTPS, for the devices
the owner allowed. Nothing else on the tailnet gets in, and nothing outside the tailnet can reach it: the board
never runs `tailscale funnel`.

## Devices, not logins

One tailnet login is often signed in on many machines, some of them other people's. A login proves nothing about
who is holding the device, so the board authorises by device: by the device's stable node ID, from the
`network.allowed_devices` setting. The setting starts empty.

| Role | What the device gets |
| --- | --- |
| owner | The owner on the page: every page, every write the local page can make, and its own owner page session, so it needs no `chaos owner login` |
| viewer | Every page, read-only: GET requests and read ops only |
| anything else | 403, and a ledger row (one per device per hour) |

The board's own machine is never on the list. A request from it over the tailnet would come from any process
there, agents included, so it is refused; open the board on its loopback address instead. The same holds for
any computer you allow as owner: every process on it gets owner rights. A phone is the safer owner device.

## Commands

| Command | Who | What |
| --- | --- | --- |
| `chaos plugin grant tailscale devices.read peers.whois` | the owner, at a terminal | lets the board run `tailscale status` and `tailscale whois` (docs/plugins.md) |
| `chaos network devices` | anyone | every device: online, OS, last seen, tags, node ID, role |
| `chaos grant network device <device> --as owner\|viewer` | the owner, at a terminal of their own | adds the device by node ID (a name is looked up once); `chaos network add <device> --role …` is the same |
| `chaos network remove <device>` (or `chaos grant revoke G<n>`) | anyone | takes it off; its page sessions end |
| `chaos network serve on` | the owner, at a terminal of their own | `tailscale serve --bg --https=443 http://127.0.0.1:<network.port>`; refused while no device is allowed |
| `chaos network serve off` | anyone | `tailscale serve --https=443 off`, only when 443 serves the board |
| `chaos network serve status` | anyone | the address, what 443 serves, funnel, the allowed count |

`serve on` also refuses while funnel is on for the machine, while port 443 serves something else, and until the
board's tailnet listener answers. The address is `https://<machine>.<tailnet>.ts.net/`. The Fleet page lists the
devices under the agents. Allowed devices show in `chaos grant list` (domain `network`) and on Approvals → Grants, each with its
revoke line.

## What each request proves

The board listens for the tailnet on a loopback port of its own (`network.port`, default the board's port + 1),
started while at least one device is allowed. Every request there must prove, in this order:

1. **It came through tailscale's proxy.** `lsof` shows only this user's processes, and tailscale's proxy runs as
   another user. So the board's end of the connection must be open, and no process lsof can see may hold the
   other end. A visible far end is a local process posing as the tailnet.
2. **It came from a tailnet address.** The proxy sets `X-Forwarded-For` to the device's address (100.64.0.0/10
   or fd7a:115c:a1e0::/48).
3. **It asked for this board.** The Host is the board's own tailnet name.
4. **The device is allowed.** `tailscale whois` names the device's node ID, and the rules engine decides
   (`can(network/device open <node ID>)`, rules.ts): it must be on the list, and it must not be this machine.

The request then passes the board's HTTP door (`http-gate.ts`) like any other, which takes the board's tailnet name
as its address. An owner device's page asks for its owner session (`GET /api/owner/session`) and gets one bound to
that device, so its owner-only calls carry the proven session the door asks for.

The board's own port refuses any forwarded request (`X-Forwarded-For` or `Tailscale-User-Login`), so pointing
`tailscale serve` at it never gives the tailnet localhost's rights.

## Limits

- The tailscale plugin's grant binds to the `tailscale` binary. An upgrade drops it, and every tailnet request
  gets 503 until the owner grants again. Needs You carries the grant line while a device is allowed.
- Another OS user on the board's machine is invisible to lsof, like the proxy. The check stops this user's
  processes (the agents), not another account's.
- A later relay for moved panes can reach other machines through the same plugin.
