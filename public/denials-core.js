// Bulk review of denied tool calls (docs/permissions.md), shared by the Denied page and the tests.
// Pure: the selection pages through in batches of denials.batch_size (5 by default, at most 10). Only
// confirm() moves to the next batch, and it refuses while a high-risk item in the batch is not
// acknowledged by name. There is no way to confirm several batches at once.
(() => {
const MAX = 10, DEFAULT = 5;

/** The batch size from the setting: an integer 1–10, else the default. */
function batchSize(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 ? Math.min(MAX, n) : DEFAULT;
}

/** A review of items ({ id, risk: string[] }) in batches. */
function review(items, size) {
  const n = batchSize(size);
  const batches = [];
  for (let i = 0; i < items.length; i += n) batches.push(items.slice(i, i + n));
  let k = 0;
  const acks = new Set();
  const current = () => batches[k] ?? null;
  const unacked = () => (current() ?? []).filter((x) => x.risk?.length && !acks.has(x.id));
  return {
    size: n,
    get index() { return k; },
    get total() { return batches.length; },
    current,
    done: () => k >= batches.length,
    /** The person confirms the risk of one high-risk item (the second confirmation). */
    ack(id) { if ((current() ?? []).some((x) => x.id === id)) acks.add(id); },
    acked: (id) => acks.has(id),
    unacked,
    /** Confirm the shown batch: returns its items and shows the next one. */
    confirm() {
      const b = current();
      if (!b) throw new Error("nothing left to review");
      const left = unacked();
      if (left.length) throw new Error(`confirm the risk of ${left.length} high-risk item${left.length === 1 ? "" : "s"} first`);
      k++;
      return b;
    },
  };
}

globalThis.DenialsCore = { MAX, DEFAULT, batchSize, review };
})();
