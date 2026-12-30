// UI controls with no CLI counterpart, each with its reason (shared by the parity test and the browser audit).
/** Controls with no CLI counterpart, each with the reason. Anything else must name a registry op. */
export const UI_ONLY: Record<string, string> = {
  "ui:menu": "opens the row menu; each menu item carries its own op",
  "ui:display": "expands or collapses a row's tag pills (display only)",
  "ui:close": "closes an overlay or the drawer",
  "ui:help": "opens the help overlay; the CLI equivalent is `chaos help`, a built-in",
  "ui:jump": "the jump palette (Ctrl+J): scrolls this page or switches pages; changes nothing",
  "ui:go": "go mode (g, then a key): scrolls to a Focus group or switches pages; changes nothing",
  "ui:tour": "steps through the start guide (Next/Back)",
  "ui:focus": "gives the page keyboard focus",
  "ui:select": "moves the keyboard selection; agents address items by id",
  "ui:doc-link": "opens AGENTS.md, a file in the repo",
  "ui:section-nav": "scrolls to a Settings section",
  "ui:copy-text": "copies a shown line to the clipboard; the CLI prints it (`chaos mcp --print`)",
  "ui:passkey": "the owner's phone signs an approval with Face ID (passkey.ts); agents have no passkey, so no CLI or MCP form (docs/owner-approvals.md)",
  "ui:denial-approve": "a person approves their own agents' denied actions; agents must not approve themselves (docs/permissions.md)",
  "ui:filter": "edits the one filter (the URL's ?f=); each page then reads through its op with the same flags: focus, needs, denials, stats, compute (--filter, --tag, --status, …)",
  "ui:expand": "shows the rest of a long doc in the drawer (display only)",
  "ui:act": "a row's pane action from the action registry (actions.ts), run through POST /api/act: open, paste, submit, copy, ask-master, done, dismiss; owner actions are human only (agents must not act for the owner); the agent-safe ones are the act op",
  "ui:undo": "Undo in the top note after Archive or Trash: runs Restore on that row (chaos item restore <id>)",
  "ui:quick-reply": "submits a reply (paste + Enter) into a pane idle at its prompt, from Needs You; human only, never an op: agents must not answer for the owner",
  "ui:denial-send": "pastes the approval (approvals.submit_text) into the agent's pane for the person to submit; human only, no op, so agents can't approve themselves (docs/permissions.md)",
  "ui:audition": "plays one of the game theme's sounds on the page (WebAudio); the terminal has no sound to audition",
  "ui:denial-select": "ticks denied rows for bulk review (display only)",
  "ui:nav": "folds a sidebar section, widens or narrows the sidebar, or opens it on a narrow window (display only); the pages themselves carry their op",
  "ui:pick": "ticks or unticks a row under Ready to clean (display only until Apply, which cleans what is ticked); the CLI names rows with storage apply --items",
  "ui:owner-clean": "the owner removes a worktree with unique work (its recovery bundle first) or clears caches no grant covers, from a machine's cleanup page (POST /api/storage/owner): only from the owner's browser session, which `chaos owner login` starts; human only, no op, so no agent path; the terminal has chaos storage clean-path and chaos storage caches",
  "ui:move-act": "the owner approves, approves with a cap, rejects, holds or asks about a move (POST /api/moves/<id>/act): only from the owner's browser session, which a terminal login starts (owner-session.ts); no op, so no agent, CLI or MCP path (docs/your-moves.md)",
  "ui:view": "switches which detail tables a page shows (display only, kept in the URL); the CLI prints every section: chaos compute, chaos storage",
};

/** Endpoints a person uses and no agent may (docs/permissions.md): no registry op, and each refuses any non-UI actor with 403 (test/denials.test.ts). */
export const HUMAN_ONLY = ["/api/act"]; // owner actions there are human only (copy and open are also the agent-safe act op)
