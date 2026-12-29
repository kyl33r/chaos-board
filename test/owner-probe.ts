// The owner typing at a real terminal, for tests that grant as the owner: bun test runs with no tty, so without this
// every grant in a test reads as an agent's own (grant-ledger.ts) and is bound to no pane.
import * as gl from "../grant-ledger";

export function ownerTerminal() {
  gl.probe.tty = () => true;
  gl.probe.chain = () => ["/bin/zsh", "/usr/bin/login", "/Applications/Terminal.app/Contents/MacOS/Terminal"];
  gl.probe.env = () => ({});
}
ownerTerminal();
