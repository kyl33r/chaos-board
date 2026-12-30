// The tailnet device a request came from (docs/network.md). The network listener (network.ts) proves it and pins it
// to the request; code that serves the request (the owner session, the read-only rule for viewers) asks here. A
// request with no peer came in on the board's own loopback port.
export type Role = "owner" | "viewer";
export interface Peer { id: string; name: string; os: string; role: Role }

const peers = new WeakMap<Request, Peer>();
export const pin = (req: Request, p: Peer) => { peers.set(req, p); };
export const peerOf = (req: Request): Peer | null => peers.get(req) ?? null;
