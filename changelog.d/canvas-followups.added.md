**The map turns Top→Bottom, explains its icons, and saves itself.** A Left→Right | Top→Bottom toggle on every canvas
map (the ledger starts Top→Bottom, with a long list of cards set out in rows inside a frame). A Key lists each icon
with its colour and meaning; each icon names its kind on hover, and each card's subtitle starts with the kind word.
Pins, the selected card, the zoom and the direction autosave per user, view and page (`chaos canvas state --dir
--viewport`); a small status says saved, offline (retrying) or not saved; Reset layout drops the pins and the zoom.
A preview's map autosaves into its own copy. `chaos update` now fails its smoke check when a declared package isn't
installed, and `/vendor/xy.js` answers 503 with the fix instead of an error page.
