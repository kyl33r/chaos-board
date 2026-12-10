#!/bin/sh
# Responsive check against a running server in a cmux browser surface: for each page and width,
# set the viewport, assert nothing extends past the right edge, and save a dark screenshot.
# Usage: scripts/responsive-check.sh <surface> [base-url] [out-dir]
S=${1:?surface}; BASE=${2:-http://127.0.0.1:4790}; OUT=${3:-shots/responsive}; mkdir -p "$OUT"
fail=0
for page in "" compute stats secrets denied settings; do
  for w in 360 480 640 768 853 1024 1440; do  # 640, 853 and 1024 are 200%, 150% and 125% zoom at 1280
    cmux browser "$S" viewport $w 900 >/dev/null
    cmux browser "$S" navigate "$BASE/$page?theme=dark" >/dev/null; sleep 2.5
    r=$(cmux browser "$S" eval "(() => { const W = innerWidth; const bad = [...document.querySelectorAll('body *')].filter((e) => { const b = e.getBoundingClientRect(); if (!b.width || e.closest('[hidden], .page[hidden]') || getComputedStyle(e).visibility === 'hidden') return false; let p = e.parentElement; while (p && p !== document.body) { const o = getComputedStyle(p).overflowX; if (o === 'auto' || o === 'scroll' || o === 'hidden') return false; p = p.parentElement; } return b.right > W + 1; }).slice(0, 4).map((e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (e.className && typeof e.className === 'string' ? '.' + e.className.split(' ').join('.') : '') + ':' + Math.round(e.getBoundingClientRect().right)); const titles = [...document.querySelectorAll('.item > .title')].filter((t) => !t.closest('[hidden]')); const squeezed = titles.filter((t) => { const b = t.getBoundingClientRect(); return b.width < Math.min(160, W * 0.4) || b.height < 12; }).slice(0, 3).map((t) => t.textContent.slice(0, 30)); if (squeezed.length) bad.push('squeezed titles: ' + squeezed.join(' | ')); return JSON.stringify({ sw: document.documentElement.scrollWidth, W, bad, titles: titles.length }); })()")
    name=${page:-board}
    cmux browser "$S" screenshot --out "$OUT/$name-$w.png" >/dev/null
    case "$r" in *'"bad":[]'*) ok=$(echo "$r" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("ok" if d["sw"] <= d["W"] else "FAIL")');; *) ok=FAIL;; esac
    [ "$ok" = ok ] || fail=1
    echo "$ok $name $w $r"
  done
done
cmux browser "$S" viewport reset >/dev/null
exit $fail
