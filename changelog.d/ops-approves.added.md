**Merges and releases can apply under an owner approval.** A merge or release op may declare `approves = "merge {ref} at {sha}"`;
`chaos ops run` then applies only for a pane holding an owner approval for exactly that action, and consumes it.
Without one it prepares the owner's line or refuses. Any caller, harness or not, meets the same gate. See docs/ops.md.
