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
  "ui:denial-approve": "a person approves their own agents' denied actions; agents must not approve themselves (docs/permissions.md)",
  "ui:denial-send": "pastes \"Approved by the owner: …\" into the agent's pane for the person to submit; human only, no op, so agents can't approve themselves (docs/permissions.md)",
  "ui:denial-copy": "copies a denied command for the person to run by hand; human only (docs/permissions.md). `chaos denials show <id>` prints it",
  "ui:denial-rule": "shows, copies or (when the owner turned writes on) writes one exact allow rule; human only, never an op (docs/permissions.md)",
  "ui:denial-dismiss": "hides a denied row (logged); human only, like approve (docs/permissions.md)",
  "ui:denial-select": "ticks denied rows for bulk review (display only)",
  "ui:denial-review": "pages through the selected denied rows in batches, each confirmed by the person (docs/permissions.md)",
};

/** Endpoints a person uses and no agent may (docs/permissions.md): no registry op, and each refuses any non-UI actor with 403 (test/denials.test.ts). */
export const HUMAN_ONLY = ["/api/denials/send", "/api/denials/copy", "/api/denials/rule", "/api/denials/dismiss"];
