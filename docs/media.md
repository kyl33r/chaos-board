# Media in the autonomy trail

Agents attach screenshots, images, short clips and PDFs to what they report, so the owner sees the evidence
next to the claim. The files never leave the board: they are not in any repository and are never pushed.

## Attach

```sh
chaos attach item 12 shot.png --caption "the login form after the fix"
chaos attach decision 7 diagram.pdf
chaos item report 12 "pushed the fix" --attach before.png --attach after.png
chaos item done 12 "merged !34" --attach result.png
chaos decide "Use a grid" --project alpha --kind design --basis judgment --attach mock.png
```

A file links to any of: `item`, `report`, `decision`, `run`, `goal`, `approval`. One file can link to many rows.
Attaching the same file to the same row twice is one link.

## Screenshot the page you changed

```sh
chaos shot board --attach item:12                       # a page by name
chaos shot "/approvals#ledger" --select "#ledger-media"  # a path, one element
chaos shot approvals --out /tmp/a.png                    # keep the PNG, attach later
```

`chaos shot` drives a headless Chromium (`scripts/media/cdp.ts`) against the local board at
`server.port`. It refuses a URL on another host; only the owner can pass `--allow-remote`.

It uses `CHAOS_BROWSER` when set, else Playwright's headless shell when installed, else a Chrome-family
browser. A full Chrome for Testing in headless mode can stall on the capture on some Macs; the shell does
not. A cold shot takes about 2 s, and its line says how long the browser and the page took. Past
`media.shot_timeout_s` (default 30) it gives up, kills the browser and names the stage it was in: starting
the browser, loading the page or capturing.

## What the store keeps

| Rule | Value |
| --- | --- |
| Where | `<database folder>/media/<sha256>.<ext>`, mode 0600 (`CHAOS_MEDIA_DIR` overrides) |
| Types | png, jpg, webp, gif, mp4, pdf, judged by the file's bytes, never its name |
| Caps | `media.max_image_mb` 10, `media.max_video_mb` 25, `media.max_pdf_mb` 10 |
| Images | EXIF, XMP, IPTC, text chunks, timestamps and comments are removed before hashing |
| Record | sha256, type, bytes, width and height, caption, who attached it, when, its links |

Stripping EXIF also removes the orientation flag, so a phone photo can show rotated. Clips and PDFs are kept
as they are.

## Trust

Every attach, removal and cleanup is one row of the media ledger: append-only (an update or delete trigger
refuses edits) and hash-chained, each row carrying the file's sha256. A decision row with attachments also
stores their hashes in the decision ledger's own chain. `chaos media verify` re-hashes every file, walks both
chains and names what fails: a file whose bytes changed, a missing file, an edited or removed row.

## Read

```sh
chaos media list [--kind item --id 12] [--project alpha] [--since 7]
chaos media show 2e76fa12          # the hash or its first 8+ characters
chaos media open 2e76fa12 --go     # open it on this machine
```

On the page: thumbnails on Board rows, in the item drawer (its own files and each report's), and in Approvals'
Decide, Review and Ledger lanes. A click opens a lightbox with the caption, who attached it, the rows it is on
and its hash. The Ledger lane ends with a gallery, filtered by project, kind and date.

## Privacy and cleanup

- Attachments are private to this board. Attaching to an item that links to a pull request or a remote page
  prints a warning: the file stays here, so don't paste it there. `chaos export` says how many attachments it
  leaves out.
- `chaos media rm <hash>` is the owner's only. The file goes; a tombstone row stays in the ledger.
- `chaos media clean request --older-than 30` asks the owner to remove files older than 30 days that no open
  row links (an open item or goal and their reports, a live decision, a run in flight, an open approval). It
  shows on Settings → Cleanup with the line the owner types: `chaos media clean --request N --apply`. Each
  file is checked again when the owner applies it.
