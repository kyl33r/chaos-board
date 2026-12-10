// UI controls with no CLI counterpart, each with its reason (shared by the parity test and the browser audit).
/** Controls with no CLI counterpart, each with the reason. Anything else must name a registry op. */
export const UI_ONLY: Record<string, string> = {
  "ui:menu": "opens the row menu; each menu item carries its own op",
  "ui:display": "expands or collapses a row's tag pills (display only)",
  "ui:close": "closes an overlay or the drawer",
  "ui:help": "opens the help overlay; the CLI equivalent is `chaos help`, a built-in",
  "ui:tour": "steps through the start guide (Next/Back)",
  "ui:focus": "gives the page keyboard focus",
  "ui:select": "moves the keyboard selection; agents address items by id",
  "ui:doc-link": "opens AGENTS.md, a file in the repo",
  "ui:section-nav": "scrolls to a Settings section",
  "ui:copy-text": "copies a shown line to the clipboard; the CLI prints it (`chaos mcp --print`)",
};
