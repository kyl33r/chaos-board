// The Board's one card and row mapping (public/card-routes.js, docs/board-glance.md "The rule"), for the server: the
// page and the server read the same file, so a retired card URL, a db-row card's rows and the page's cards agree.
import "./public/card-routes.js";

export interface CardRoutesApi {
  CARDS: string[];
  ROWS: string[];
  card(c: string | { kind: string; link?: string; source?: string; name?: string }, data?: unknown): string | null;
  row(kind: string, r: Record<string, unknown>): string | null;
  source(src: string): string | null;
  retired(pathname: string): string | null;
}
export const CardRoutes = (globalThis as unknown as { CardRoutes: CardRoutesApi }).CardRoutes;
