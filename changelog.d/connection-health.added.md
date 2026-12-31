**Connection health per machine: a probe every 30 s, a graph on Resources, a Health row and `chaos health connection`.**
Each machine in `compute.host_ssh` gets one short niced ssh (a fresh handshake, its own ConnectTimeout) and a tailscale
ping (time, direct or relayed), and this machine its own network, every `health.conn_probe_s`; rows are kept 14 days,
folded into 5-minute rows after 24 h. Resources shows a reachability strip, the ssh and ping times, relayed stretches
and the laptop's sleep gaps (hatched, never an outage), with a drops table (start, end, length, likely cause: laptop
offline, relayed, host unreachable). The Health card gains "mini: 3 drops in 24 h, longest 4 min", which opens that
machine's graph (docs/connection-health.md).
