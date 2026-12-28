**One owner approval merges a batch: `chaos train run <name>`.** A train file lists PRs and MRs in order with
their expected heads and required checks; the owner approves "merge train <name> at <digest>" once. Each entry
must keep its head, be rebased on its target (or rebased by the forge with an identical patch, when allowed), be
mergeable and have its checks green; each merge is pinned to the head and gets a ledger row. The train stops at
the first failure with why and the owner's line, and resumes under the same approval. GitHub and GitLab; it never
pushes. `--dry-run` checks only (docs/merge-train.md).
