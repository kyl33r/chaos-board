**The Board no longer refreshes under you.** Every push of new data (every second or two on a busy board) and the
project row's 30-second read used to rebuild every card, so a text selection, a hover, a card's scroll and an open
popover's anchor were lost every few seconds. New data now patches the page in place (public/morph.js): what you have
open stays open and only what changed is written. The one full reload, a restart with newer code, keeps your place
on the page. See docs/performance.md, "Live updates patch in place".
