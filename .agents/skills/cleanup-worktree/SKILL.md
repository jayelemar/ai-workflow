---
name: cleanup-worktree
description: Inventory and clean bulk-selected plans, task-owned local resources, worktrees, and records after exact confirmation. Use for plan or task-worktree cleanup requests; preserve branches and unrelated resources.
---

# Cleanup Worktree

Read and follow the complete [cleanup procedure](references/cleanup-procedure.md)
before inventory, confirmation, or mutation. It owns selection, ownership checks,
resource cleanup, filesystem removal, verification, and failure recovery.

Resolve this skill's canonical source through its generated discovery link to
locate the source `.ai/` and containing workspace. Verify the original workspace;
reject invocation from copied workflow context beneath `.worktrees/`. Discovery
links do not authorize following symlinks in cleanup targets or their ancestors.

Discover and validate direct source plan names before accepting `CLEAN_UP_ALL`,
`CLEAN_UP_EXCEPT <plan-file>, <plan-file>`, or `CANCEL`. Build one complete
preview for the selected plans. Verify relevant excluded ownership and use so
well-identified active exclusions can be preserved. Show the selected and
preserved targets before requesting exact `PROCEED_CLEAN_UP` or `CANCEL`.
Skill selection, scope selection, or invocation alone authorizes no deletion,
implementation, or delivery.
