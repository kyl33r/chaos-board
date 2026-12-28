**Owner approvals, step 1.** A pane asks for one exact action (`chaos approval request "merge !123 at aa618261"`);
the owner approves it at a terminal (`chaos approve 7`): one pane, single use, 24 hours, journaled. The pane runs
`chaos approval check "…" --use` before it acts, and the check refuses an edited, used-up, expired or revoked
approval. Requests wait in Approvals → Decide; live approvals sit in Grants with their revoke line. Publishing,
settings, logins, secrets, permissions and grants are never approvable. See docs/owner-approvals.md.
