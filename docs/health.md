# Health page and connectors (design)

Status: proposal, not built. Waiting for the owner to read it; nothing is built before that.

## Goal

One page that answers "is anything I run on fire?" without opening Grafana: firing alerts, a few
pinned metrics as sparklines, and a grid of HTTP status checks, each with a link out to the full
dashboard. The data comes from **connectors**: generic, read-only adapters to observability systems.
The product ships the adapters; which systems, URLs and queries a deployment uses are rows in SQLite,
set through Settings or the CLI. No company host, datasource id or query appears in the code.

## Connectors

A connector is one system the board reads from.

```sql
CREATE TABLE IF NOT EXISTS connectors (
  name TEXT PRIMARY KEY COLLATE NOCASE,     -- "grafana", "am-prod"
  kind TEXT NOT NULL,                        -- grafana | prometheus | alertmanager | loki | http
  base_url TEXT NOT NULL,                    -- https://grafana.example.com
  auth_kind TEXT NOT NULL DEFAULT 'none',    -- none | bearer | basic
  auth_ref TEXT NOT NULL DEFAULT '',         -- name of a row in `secrets` (never the value)
  refresh_s INTEGER NOT NULL DEFAULT 60,     -- cache TTL for everything read through it (min 15)
  timeout_ms INTEGER NOT NULL DEFAULT 5000,
  rate_per_min INTEGER NOT NULL DEFAULT 30,  -- upstream requests per minute, all callers together
  enabled INTEGER NOT NULL DEFAULT 1,
  dashboard_url TEXT NOT NULL DEFAULT '',    -- the "open full dashboard" link
  options TEXT NOT NULL DEFAULT '{}',        -- per-kind JSON, validated by the adapter
  updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL
);
```

Each kind is one small module (`health/<kind>.ts`) with the same shape:

```ts
interface Adapter {
  kind: string;
  validateOptions(o: unknown): Options;               // refuses unknown keys
  alerts?(c: Conn): Promise<Alert[]>;                  // firing alerts
  series?(c: Conn, q: TileQuery): Promise<Series>;     // a range query -> points
  check?(c: Conn, t: CheckSpec): Promise<CheckResult>; // one HTTP probe
  test(c: Conn): Promise<{ ok: boolean; detail: string }>; // a cheap read: buildinfo, /api/health
}
```

`Conn` wraps `fetch` so adapters never see the token (see Auth).

| Kind | Endpoints (GET only, except the two noted) | Gives |
| --- | --- | --- |
| `grafana` | `/api/health`; `/api/alertmanager/grafana/api/v2/alerts` (Grafana-managed alerts); `/api/alertmanager/<am-uid>/api/v2/alerts` (an Alertmanager datasource, option `alertmanager_uids`); `/api/datasources/proxy/uid/<ds-uid>/api/v1/query_range` (Prometheus datasources); `/api/dashboards/uid/<uid>` (only to copy a panel's query, see Tiles) | alerts, series |
| `prometheus` | `/api/v1/query`, `/api/v1/query_range`, `/api/v1/status/buildinfo` | series. Works for Prometheus, Thanos, Mimir, VictoriaMetrics |
| `alertmanager` | `/api/v2/alerts?active=true&silenced=false&inhibited=false`, `/api/v2/status` | alerts |
| `loki` | `/loki/api/v1/query_range` with a metric query only | counts as series |
| `http` | the URL itself, GET or HEAD | a status check |

One Grafana connector with a Viewer service-account token covers alerts and metrics for every
datasource that Grafana can reach. That is the expected first setup; the direct `prometheus` and
`alertmanager` kinds are for systems without a Grafana in front.

Grafana's `/api/ds/query` is a POST. The adapter does not use it: the datasource proxy path is a GET
with the same result for Prometheus datasources. The `loki` kind uses GET `query_range` too.

## What the page shows

```
 Health                                    grafana ● ok   am-prod ● ok   loki ● 3m stale   [Open Grafana ↗]
 ─ Firing (3) ─────────────────────────────────────────────────────────────────────────────────
  CRIT  QueueLagHigh   env=prod job=ingest            since 14:02 (38m)   lag above 50k  ↗
  WARN  DiskFillingUp          env=staging instance=db-2      since 11:40 (3h)                    ↗
  WARN  LBConnectionsHigh      env=prod                      since 14:31 (9m)                    ↗
 ─ Tiles ──────────────────────────────────────────────────────────────────────────────────────
  ┌ Ingest rate ─────────┐ ┌ API p99 ────────────┐ ┌ Error logs / 5m ────┐
  │ 41.2k/s  ▁▂▃▅▆▇▆▅▆▇ │ │ 412 ms ▂▂▃▃▇█ WARN │ │ query failed: 504   │
  └──────────────────────┘ └─────────────────────┘ └─────────────────────┘
 ─ Checks ─────────────────────────────────────────────────────────────────────────────────────
  ● api /healthz  200 · 84 ms     ● docs  200 · 120 ms     ○ status page  timeout (5 s) · last ok 12:10
```

1. **Firing alerts**, from every connector that gives alerts, merged and sorted by severity then age.
   Each row: severity, alert name, trimmed labels, since-when, the `summary` annotation (first 200
   characters), and a link (the alert's `generatorURL`, or the connector's `dashboard_url`).
   Labels shown: `severity`, `env`, `cluster`, `namespace`, `job`, `service`, `instance`, plus the
   setting `health.alert_labels`. Others are dropped before they reach the cache.
   Silenced and inhibited alerts are left out; a count of them sits under the heading.
2. **Tiles**: pinned queries drawn as sparklines with the current value, unit and a warn/crit
   colour (see Tiles).
3. **Checks**: a grid of `http` tiles: up/down, status code, latency, last success.
4. **Connector chips** in the header: ok, error (with the message), stale (cached data older than
   2× its refresh), disabled. **Open dashboard ↗** uses the first connector's `dashboard_url`.

Every tile, check and connector fails on its own: one red cell with the error; the rest of the page
renders from whatever answered. The page itself never waits on an upstream: it renders from the
cache and then refreshes cells as fresh answers arrive.

**No Grafana embedding.** An iframe would need Grafana's `allow_embedding`, anonymous access or a
shared cookie; all three widen the exposure of the owner's Grafana. The **render API** (PNG of a
panel) is not worth it either: it needs the separate image-renderer plugin on the Grafana side,
costs a headless Chromium per render, and the PNG ignores the board's theme. Sparklines drawn from
the raw points are cheaper, themeable and readable by agents. Revisit only if a panel type matters
that a sparkline can't show (heatmaps).

## Tiles

```sql
CREATE TABLE IF NOT EXISTS health_tiles (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  connector TEXT NOT NULL REFERENCES connectors(name) ON UPDATE CASCADE,
  type TEXT NOT NULL,                 -- series | check
  query TEXT NOT NULL DEFAULT '',     -- PromQL or LogQL metric query; for checks, the path or URL
  datasource TEXT NOT NULL DEFAULT '',-- grafana kind: the datasource uid
  source TEXT NOT NULL DEFAULT '',    -- "panel:<dashboard uid>/<panel id>" when copied from a panel
  unit TEXT NOT NULL DEFAULT '',      -- "", "%", "ms", "s", "bytes", "/s", or free text
  warn REAL, crit REAL,
  direction TEXT NOT NULL DEFAULT 'above', -- above | below (below: low values are bad)
  range_s INTEGER NOT NULL DEFAULT 3600, step_s INTEGER NOT NULL DEFAULT 60,
  expect TEXT NOT NULL DEFAULT '{}',  -- checks: {"status":200,"json":{"path":"status","equals":"ok"}}
  position INTEGER NOT NULL
);
```

- A series query must return at most 10 series; the tile shows the first by default, or the sum
  (`--reduce sum|max|first`). Points are capped at 500 per series.
- **From a Grafana panel**: `chaos tile add --from-panel <dashboard-uid>/<panel-id> --var env=prod`
  reads the dashboard JSON once, takes the panel's first Prometheus target and datasource uid,
  substitutes the given template variables (a variable left unset is an error, so an empty `$env`
  can't silently match every cluster), and stores the result. The tile does not follow later panel
  edits; `chaos tile update <id> --from-panel …` copies it again.
- Loki tiles must be metric queries (`count_over_time`, `rate`, `sum by` …). The adapter refuses a
  response whose `resultType` is `streams` without reading its values, so no log line ever reaches
  the board.

## Auth

- One **read-only** credential per connector: a Grafana service account with the Viewer role, or a
  Prometheus/Alertmanager bearer token or basic-auth pair. The owner, or devops, creates it; the
  board never creates, requests or rotates tokens.
- The **value** lives in the macOS keychain (or a 0600 file outside the repo on other systems). The
  connector's `auth_ref` names a row in the existing `secrets` table whose check is
  `keychain:<service>[@<keychain>]` or `path:<file>`. `connector add` refuses an `auth_ref` that is
  missing or has another check form.
- `scripts/health-token.sh <connector>` is the one way to store it. The owner runs it in their own
  shell: it calls `security add-generic-password -s chaos-health-<connector> -a chaos -w` with no
  value argument, so `security` prompts for the value (never echoed, never in shell history), then
  runs `chaos secret add chaos-health-<connector> --kind api-key --check keychain:chaos-health-<connector>
  --used-by "connector <connector>"`. The Secrets page then lists it like any other secret, metadata only.
- **This is a scope change, called out:** until now the board never reads a secret value. A
  connector request now reads one, in the server process, at request time (`security
  find-generic-password -s … -w`, or reading the 0600 file after checking its mode), keeps it in a
  local variable for that one `fetch`, and drops it. It is never written to SQLite, the cache, the
  event log, a log line, an error message, an API response or a CLI output.
- `Conn.fetch` attaches the header only when the request's origin equals the connector's
  `base_url` origin. Redirects are not followed (`redirect: "manual"`); a 3xx is an error naming the
  target host. Upstream error bodies are cut to 200 characters and passed through `redact()` before
  they are cached or shown.
- **Plain http is refused** unless the host is `localhost`, a loopback address, a Tailscale address
  (100.64.0.0/10, fd7a:115c:a1e0::/48) or a `*.ts.net` name. The check runs on `add`, on `update`
  and again before every request.
- In a multi-device setup (docs/multi-device.md) only the server host makes connector requests, so
  only its keychain holds connector tokens.

## Safety and cost

- **Read-only by construction.** `Conn.fetch` allows GET and HEAD only, and each adapter has an
  allowlist of path patterns (the table above). Silencing alerts, editing dashboards and anything
  else that writes is out of scope.
- **Rate limit and timeout** per connector: a token bucket of `rate_per_min`, shared by the web UI
  and the CLI because both go through the server's cache. Timeout `timeout_ms` (cap 15 s). At most
  4 requests in flight per connector. Responses over 2 MB are cut off and reported as an error.
- **Cache** in the existing `cache` table: key `health:<connector>:<hash of request>`, TTL the
  connector's `refresh_s`. A failed refresh keeps the last good value, marked stale with its age.
  After 3 failures in a row a connector backs off (1, 2, 4 … up to 15 minutes); `chaos connector
  test` and the page's refresh button skip the backoff once.
- **Nothing runs in the background** (the Compute page's rule). Requests happen when the page is
  open (it polls at the shortest `refresh_s` among its tiles) or when the CLI asks.
- **No PII pulled.** Alert labels are trimmed to an allowlist, annotations to `summary`, Loki to
  counts. `description` annotations and Loki log lines are never read.

## Agents (CLI and registry)

| Command | | What it does |
| --- | --- | --- |
| `chaos health [--connector --refresh --only alerts\|tiles\|checks]` | read | Firing alerts, tile values (current, warn/crit state, last 12 points) and checks, plus each connector's state. `--refresh` skips the cache (still rate limited). |
| `chaos connector list` | read | Connectors with kind, URL, auth kind, auth_ref, state, last error. Never a token. |
| `chaos connector add <name> <kind> <url> [--auth --auth-ref --refresh --timeout --rate --dashboard-url --options --reason]` | write | Add or update (by name). Validates the scheme rule, the auth_ref and the options. |
| `chaos connector update <name> [same flags, --enabled]` | write | Edit fields. |
| `chaos connector delete <name> [--reason]` | write | Delete a connector with no tiles. |
| `chaos connector test <name>` | read | One cheap request (`/api/health`, `buildinfo`, `/api/v2/status`) and the result. Network, but no state change. |
| `chaos tile add <name> <connector> [query] [--type --datasource --from-panel --var --unit --warn --crit --direction --range --step --expect --reduce --reason]` | write | Add a series tile or a check. |
| `chaos tile list` / `chaos tile update <id> …` / `chaos tile delete <id>` / `chaos tile move <id> <to>` | read / write | The usual. |

`chaos health --json`:

```json
{ "ok": true,
  "connectors": [{ "name": "grafana", "kind": "grafana", "state": "ok", "age_s": 12, "error": null }],
  "alerts": [{ "connector": "grafana", "name": "QueueLagHigh", "severity": "critical",
               "since": "2026-12-10T14:02:00Z", "labels": { "env": "prod", "job": "ingest" },
               "summary": "lag above 50k", "link": "https://…" }],
  "suppressed": 2,
  "tiles": [{ "id": 1, "name": "Ingest rate", "value": 41200, "unit": "/s", "state": "ok",
              "points": [[1765375200, 40100], "…"], "age_s": 12, "error": null }],
  "checks": [{ "id": 4, "name": "api /healthz", "up": true, "status": 200, "ms": 84, "last_ok": "…" }] }
```

`state` is `ok | warn | crit | stale | error | disabled`. An on-call style pane runs
`chaos health --json` and reads `alerts` and every non-`ok` state. Every write logs an event like
any other op; the UI controls carry `data-op`, so test/parity.test.ts covers the new ops.

Settings (group `integrations`): `health.alert_labels` (extra labels to keep), `health.default_refresh_s`,
`health.max_series`. Connectors and tiles are rows, not settings, so they export and import with the
board (tokens stay in the keychain; an imported connector shows "auth_ref missing" until the
owner runs the token script on the new host).

## Nav

Page 5 is now **Needs You**, and Settings is already the gear at the
right of the header (key `,`). So Health would be **page 6** (key `6`, URL `/health`), unless the
owner wants Health on 5 and Needs You on 6. **Owner's call.** The Health link carries a small badge:
the count of firing critical alerts, red when non-zero.

## Build plan

Each step ships on its own with tests against a local fake upstream (`Bun.serve` in the test); no
test touches a real system.

1. **Connectors.** Table, `connector add|update|list|delete|test`, `Conn` (auth from keychain/file,
   origin-bound header, no redirects, scheme rule, GET/HEAD only, rate limit, timeout, size cap),
   `scripts/health-token.sh`. Tests: the token reaches only the fake upstream's origin; it never
   appears in the DB file, events, cache, CLI output or errors; plain http to a non-local host is
   refused; a redirect to another host is not followed.
2. **Alerts.** `alertmanager` and `grafana` adapters' `alerts()`, `chaos health --only alerts`, and the
   Health page with the Firing section and connector chips. Nav key and badge.
3. **PromQL tiles.** `prometheus` adapter and Grafana's datasource proxy, `tile add|list|…`,
   sparklines, thresholds. **Steps 1-3 are the first useful release:** firing alerts plus three
   PromQL tiles.
4. **Checks.** `http` kind, the Checks grid.
5. **Loki counts.** `loki` adapter with the streams refusal.
6. **Tile from panel.** `--from-panel` with `--var`; the Open dashboard link.

Later, only if asked: a critical alert as a Needs You row; `chaos health --exit-code` for scripts.

## Build notes

- **Nav.** A keymap entry `page.health` (op `health`, key `6`), a nav link with `data-op="health"`, the
  route in `server.ts` and in `public/nav.js`. The nav is tight at 360 px; the responsive check will
  show whether labels must collapse to the key number.
- **Shape.** Mirror Compute: read at request time, cache in `cache`, no background loop. New tables go
  through the `open()` migrations with defaults.
- **Token.** Read only inside the outgoing fetch; never in a log, event, error, API response or cache
  row; redact it from upstream error bodies. The secret scan and denylist tests can't catch a runtime
  leak, so step 1's test must check `/api/health`, the cache table and the events log for it.
- **Ops.** `connector.*` and `tile.*` go in the one registry as a page module (like `compute.ts`);
  writes take a reason and log an event, and every control carries a `data-op`.
- **Tests.** The fake upstream uses a free port.

## Open decisions for the owner

1. Health on key 6 (Needs You keeps 5), or Health on 5 and Needs You on 6?
2. Is the scope change in Auth acceptable: the server process reads a connector token from the
   keychain at request time (still never stored, logged or shown)?
3. Grafana first through one Viewer service account (alerts and metrics through Grafana), or direct
   Alertmanager and Prometheus connectors?
