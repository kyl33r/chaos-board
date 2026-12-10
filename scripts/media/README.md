# Media: screenshots and the demo video

Everything in `docs/media/` is made from a fictional demo board: a small team building "Skyline",
a weather app. Nothing comes from a real board, a real `~/.claude`, cmux or fleetq.

Regenerate everything with one command, from the repo root:

```sh
scripts/media/make.sh          # or: make.sh shots | make.sh video
```

| File | What it does |
| --- | --- |
| `seed-demo.ts` | Builds the demo board in `/tmp/chaos-demo`: tables, ~25 items, tags, priorities, needs-you items, panes in every state, 7 days of token usage, hosts and jobs, denied tool calls, secrets metadata. `--serve` also starts a server on port 4797. |
| `capture.ts` | Takes the README screenshots (1600×1000 at 2x) with headless Chromium and optimizes them with pngquant and oxipng when installed. `capture.ts 06 09` retakes only those. |
| `cdp.ts` | A small Chrome DevTools Protocol driver (no dependencies) for `capture.ts`. |
| `scrub.ts` | Rewrites API responses so this machine's hostname, user and load never reach a frame, and fails a shot if they show up anyway. |
| `make.sh` | Runs both. |
| `../../media/storyboards/chaos-board.yaml` | The demo video's storyboard, rendered by [reel](#the-video). |

## How the demo stays fictional

`seed-demo.ts` gives the server its own world: `CHAOS_DB`, `CHAOS_DATA_DIR` and `CHAOS_CLAUDE_DIR`
in `/tmp/chaos-demo`, a fake `HOME`, and fake `cmux`, `fleetq`, `ps` and `vm_stat` binaries first on
`PATH`, so pane states, Compute, Stats and Denied all come from the files it writes. Data goes in
through the `chaos` CLI, the same path agents use. The one thing the server still reads from the OS
is the coordinator's hostname, load and memory on the Compute page; `scrub.ts` replaces them in the
browser.

Before committing new media, look at every sampled frame in `docs/media/demo-frames/`
(not committed) and run:

```sh
CHAOS_DENYLIST=<private denylist> bun test test/denylist.test.ts
bun scripts/secret-scan.ts
```

## The video

The video is rendered by reel, a storyboard-to-video tool: browser scenes (Playwright with a
scripted cursor, zoom and spotlight, recorded with a CDP screencast), terminal scenes (VHS), and an
ffmpeg composer for captions, crossfades and cards. It also writes `demo-teaser.gif` and 16 sampled
frames for a by-eye check, and stops if a caption or any page text holds a token, this machine's
names or a denylist word.

```sh
REEL=<path to reel>/src/cli.ts scripts/media/make.sh video
bun <path to reel>/src/cli.ts render media/storyboards/chaos-board.yaml --only agents   # re-record one scene
```

Set `CHAOS_DENYLIST` to the private denylist and `make.sh` hands it to reel (as `REEL_DENYLIST`),
which then refuses any frame with a listed word. The video has no audio.
