---
name: cleanup-storage
description: Audit macOS storage, rank reclaimable development output, and run individually approved cleanup stages. Use for local disk usage, build output, developer downloads, Docker cache reports, and virtual devices. Route plan-owned resources and Git worktrees to cleanup-worktree and Codex transcripts to cleanup-sessions.
---

# Cleanup Storage

Read the [storage procedure](references/storage-procedure.md) before auditing.
Keep one helper session for the whole invocation. Start with a read-only audit
and capacity baseline, then offer the ranked recommendation, numbered choices,
the full report, and cancellation.

Show the helper's exact current preview before requesting a decision. Send
`CONFIRM CLEANUP` only when the operator replies with that exact command for the
displayed stage. Accept `SKIP` and `CANCEL` as documented. Base the final report on
the helper's verified results and APFS measurements.
