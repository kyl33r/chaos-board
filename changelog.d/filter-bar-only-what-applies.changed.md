**The filter bar shows only the filters a page takes.** A control that doesn't apply on a page is gone rather than
greyed, and a page that takes none (Fleet, Jobs, Secrets, Settings, Map) has no filter bar at all; the project scope
row hides the same way. Filters set elsewhere stay set and apply again on their pages. A page declares what it takes
once, in `filter/core.js` `PAGES`. See docs/layout.md, "The filter bar".
