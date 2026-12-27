**`board shot` no longer hangs.** It prefers Playwright's headless shell (a full Chrome for Testing in headless
mode could stall the capture forever), takes about 2 s cold and prints how long each stage took. Past
`media.shot_timeout_s` (default 30 s) it stops the browser and says whether it was starting the browser, loading
the page or capturing. The board's own address and the loopback names now come from the server settings and
`defaults.ts`.
