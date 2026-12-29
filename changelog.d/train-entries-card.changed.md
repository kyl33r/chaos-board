**A merge train's approval card lists what it merges.** In the Decide lane of Approvals, a pane's ask for "merge
train <name> at <digest>" now shows each entry (repo, ref, head sha) in merge order under the line, read from the
train file; a list that no longer matches the digest, or a file that can't be read, says so. `chaos needs` carries
the same entries in the row's brief (docs/merge-train.md, "The approval").
