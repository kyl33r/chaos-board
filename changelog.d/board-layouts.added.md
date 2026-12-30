**Each viewer arranges the Board their own way: Customize, then drag, resize, hide and add widgets.** The Board's
widgets sit on a grid (gridstack.js 14.1.1, MIT, vendored in `public/vendor/`). Customize (the pen left of the ⚙ in the top bar, or `e`; off by default) moves a
widget by dragging and resizes it from an edge or corner; × hides one and the catalogue adds it back; arrows move and
Shift+arrows resize from the keyboard; every change saves itself (a fading "saved ✓", retried until it lands). Each widget keeps to its own min and max size. Desktop, laptop
and phone each keep their own layout (the phone starts as one column in the desktop's order). A layout is stored per
user in the board's database as a diff from the default preset, so a new widget still appears and Reset to default is
one click; every save is a version (Undo, History, `chaos layout restore`), and named presets save, switch and share
with another user. `chaos layout list|show|save|reset|history|undo|restore` and `chaos layout preset
save|use|share|list|delete`; GET/PUT `/api/layouts`. With the default layout and Customize off, the Board looks as
before (docs/board-layouts.md).
