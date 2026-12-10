// The human-only gate: is this HTTP request from the board's own page in a person's browser?
// The page carries a per-process token (a meta tag the server writes into index.html) and the browser
// adds Sec-Fetch-Site itself. The CLI, MCP and agents have no path here: they call the registry, which
// has no approve op. A request naming any actor other than "ui" is refused outright.
import { randomBytes } from "node:crypto";

const NONCE = randomBytes(18).toString("base64url");

/** The token index.html carries for this server process. */
export const uiToken = () => NONCE;

/** True only for a same-origin request from the board page with this process's token. */
export function fromBrowserUi(req: Request): boolean {
  const actor = req.headers.get("x-chaos-actor");
  if (actor !== null && actor !== "ui") return false;
  return req.headers.get("x-chaos-ui") === NONCE && req.headers.get("sec-fetch-site") === "same-origin";
}
