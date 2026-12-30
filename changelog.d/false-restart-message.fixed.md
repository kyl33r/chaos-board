**"The board restarted: reload the page" appears only when the board really restarted.** Every page sent that for
any refused request (a read-only preview, a human-only action, a rule), so a map drag on a preview or Find cleanup
said "restarted". Now a refusal shows the server's own words; a stale token is renewed and the request sent once
more, silently; the reload line shows only when the board's start time changed and the request is still refused
(`public/uifetch.js`).
