# Themes

The ◐ button opens the theme picker. Shift+T cycles themes (not while typing in a field).
The choice is saved in the `ui.theme` setting (Settings → Appearance), with a per-browser copy
for a flash-free first paint. `?theme=<id>` overrides it for that page load.

| id | Name | Kind | Origin |
|---|---|---|---|
| `system` | System | follows the OS | Light or Dark |
| `light` | Light | light | this app's original palette |
| `dark` | Dark | dark | this app's original palette |
| `candy` | Candy | light | original to this app |
| `tokyo-night` | Tokyo Night | dark | ported, MIT |
| `night-owl` | Night Owl | dark | ported, MIT |
| `synthwave84` | SynthWave '84 | dark | ported, MIT; optional neon glow |

## How it works

- `public/themes.js` holds every theme as one token map, and applies the saved theme in `<head>`
  before first paint. It exposes `Themes.apply(id)`, `Themes.cycle()` and `Themes.setGlow(on)`.
- `bun themes.ts` generates `public/themes.css`: one `:root[data-theme="<id>"]` block per theme,
  and the system rule (`:root` is Light, plus Dark under `prefers-color-scheme: dark` when no
  `data-theme` is set). Do not edit `themes.css` by hand. The test fails when it is stale.
- `public/style.css` uses only the tokens. It keeps the old names as aliases:
  `--card` = `--surface`, `--ink` = `--text`, `--line` = `--border`, `--bad` = `--err`,
  `--drop` = `--select`. `--accent`, `--muted`, `--ok`, `--warn`, `--warn-bg`, `--idle` and `--busy`
  keep their names.
- A tag with no colour of its own takes one of `--tag-1` to `--tag-8`, picked by a hash of its name.

## Tokens

| Token | Use |
|---|---|
| `--bg` | page background |
| `--surface` | cards, header, drawer, overlays |
| `--text` | body text |
| `--muted` | secondary text |
| `--border` | lines and outlines |
| `--accent` | links, active nav, ranks, selection outline |
| `--on-accent` | text on an accent or tag fill |
| `--focus` | keyboard focus ring |
| `--select` | selected or hovered row tint, drop target |
| `--ok` `--warn` `--err` | status text |
| `--warn-bg` `--idle` `--busy` | chip colours: the "needs you" badge, pane state dots |
| `--shadow` | drawer, overlay and picker shadow |
| `--scrim` | backdrop behind overlays |
| `--tag-1` … `--tag-8` | tag palette |

## Contrast

`bun test test/themes.test.ts` computes the WCAG 2.x contrast ratio of every theme:

- 4.5:1 or more: text on bg, text on surface, muted on surface.
- 3:1 or more: accent, ok, warn, err and each of the 8 tag colours on surface.

## Ported themes

Colour values only are taken. No code, CSS or artwork is copied. Each source was checked for its
licence before use. All three are MIT, which allows use and modification with the copyright notice
kept. The notices are reproduced below.

### SynthWave '84

- Source: <https://github.com/robb0wen/synthwave-vscode>, file `themes/synthwave-color-theme.json`
- Licence: MIT, <https://github.com/robb0wen/synthwave-vscode/blob/master/LICENSE>
- Copyright (c) 2019 Robb Owen

| Token | Value | Source key |
|---|---|---|
| bg | `#171520` | `activityBar.background` |
| surface | `#262335` | `editor.background` |
| text | `#ffffff` | `foreground` |
| muted | `#848bbd` | comment token colour |
| border | `#495495` | `editorGroup.border` |
| accent, tag-1 | `#ff7edb` | `terminal.ansiMagenta` |
| focus, tag-2 | `#36f9f6` | token colour (cyan) |
| select | `#37294d` | `list.hoverBackground` (alpha dropped) |
| ok, tag-3 | `#72f1b8` | `terminal.ansiGreen` |
| warn, busy, tag-4 | `#fede5d` | `terminal.ansiBrightYellow` |
| err, tag-6 | `#fe4450` | `errorForeground` |
| idle | `#03edf9` | `terminal.ansiCyan` |
| tag-5 | `#f97e72` | `textLink.foreground` |
| tag-7 | `#b893ce` | `gitDecoration.modifiedResourceForeground` (alpha dropped) |
| tag-8 | `#ff8b39` | token colour (orange) |
| on-accent | `#262335` | surface |
| warn-bg, shadow, scrim | derived | not in the source |

Glow: the picker's "Neon glow on accent text" toggle (off by default, shown only for this theme)
adds a `text-shadow` in the accent colour to accent text. The effect is written for this app and
is inspired by, not copied from, the original's optional glow.

Tuning: none needed.

### Tokyo Night

- Source: <https://github.com/tokyo-night/tokyo-night-vscode-theme> (previously `enkia/tokyo-night-vscode-theme`),
  file `themes/tokyo-night-color-theme.json`
- Licence: MIT, <https://github.com/tokyo-night/tokyo-night-vscode-theme/blob/master/LICENSE.txt>
- Copyright (c) 2018-present Enkia

| Token | Value | Source key |
|---|---|---|
| bg | `#16161e` | `sideBar.background` |
| surface | `#1a1b26` | `editor.background` |
| text | `#c0caf5` | `editorCursor.foreground` |
| muted | `#8a8fb0` | tuned from `sideBar.foreground` `#787c99` |
| border | `#292e42` | `diffEditor.diagonalFill` |
| accent, focus, tag-1 | `#7aa2f7` | `terminal.ansiBlue` |
| select | `#202330` | `list.activeSelectionBackground` |
| ok, tag-5 | `#9ece6a` | token colour (green) |
| warn, busy, tag-6 | `#e0af68` | `editorWarning.foreground` |
| err, tag-8 | `#f7768e` | `terminal.ansiRed` |
| idle, tag-3 | `#7dcfff` | `terminal.ansiCyan` |
| tag-2 | `#bb9af7` | `terminal.ansiMagenta` |
| tag-4 | `#73daca` | `terminal.ansiGreen` |
| tag-7 | `#ff9e64` | token colour (orange) |
| on-accent | `#16161e` | bg |
| warn-bg, shadow, scrim | derived | not in the source |

Tuning: muted was `#787c99` (4.18:1 on surface). It is lightened to `#8a8fb0` to pass 4.5:1.

### Night Owl

- Source: <https://github.com/sdras/night-owl-vscode-theme>, file `themes/Night Owl-color-theme.json`
- Licence: MIT, <https://github.com/sdras/night-owl-vscode-theme/blob/master/LICENSE>
- Copyright (c) 2018 Sarah Drasner

| Token | Value | Source key |
|---|---|---|
| bg | `#011627` | `editor.background` |
| surface | `#0b253a` | `input.background` |
| text | `#d6deeb` | `editor.foreground` |
| muted | `#89a4bb` | `sideBar.foreground` |
| border, select | `#1d3b53` | `editor.selectionBackground` |
| accent, idle, tag-1 | `#82aaff` | `terminal.ansiBlue` |
| focus, tag-3 | `#7fdbca` | `terminal.ansiBrightCyan` |
| ok, tag-4 | `#22da6e` | `terminal.ansiGreen` |
| warn | `#ecc48d` | token colour (strings) |
| err, tag-8 | `#ef5350` | `errorForeground` |
| busy, tag-6 | `#ffeb95` | `terminal.ansiBrightYellow` |
| tag-2 | `#c792ea` | `terminal.ansiMagenta` |
| tag-5 | `#c5e478` | `terminal.ansiYellow` |
| tag-7 | `#f78c6c` | token colour (numbers) |
| on-accent | `#011627` | bg |
| warn-bg, shadow, scrim | derived | not in the source |

Tuning: none needed. The theme's usual grey-blue, `#5f7e97`, is not used for muted because it
gives 3.67:1 on surface. `sideBar.foreground` is used instead.

### Why these two midnight themes

All four candidates are MIT: Tokyo Night (Enkia), Night Owl (Sarah Drasner), One Dark Pro
(copyright (c) 2013-2022 Binaryify) and Dracula (copyright (c) 2016 Dracula Theme). Tokyo Night
and Night Owl were picked because both use deep navy backgrounds, which fit "midnight". They also
differ from each other: Tokyo Night is indigo with pastel violet accents, and Night Owl is blue-teal.
One Dark Pro and Dracula use grey and purple-grey backgrounds, which are close to the built-in Dark
theme. Nothing was taken from One Dark Pro or Dracula.

## Candy (original)

A bright pastel light theme made for this app. It uses a pale pink page, white cards, deep grape
text, and berry, grape, sky, mint, tangerine and gold chips. It is inspired by playful game
palettes in general. No game's colours, art, logos or names are used. The saturated chip colours
are darkened so that each one passes 3:1 on white.

## Licence notice (MIT, for the ported palettes)

> Permission is hereby granted, free of charge, to any person obtaining a copy of this software
> and associated documentation files (the "Software"), to deal in the Software without
> restriction, including without limitation the rights to use, copy, modify, merge, publish,
> distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
> Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or
> substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
> NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
> NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
> DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
> OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
