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

Build and show the complete read-only inventory as bullets before accepting a
cleanup scope. Then accept only `CLEAN_UP_ALL`,
`CLEAN_UP_EXCEPT <plan-file>, <plan-file>`, or `CANCEL`; show the selected and
preserved targets in the procedure's bullet summary before requesting exact
`PROCEED_CLEAN_UP`. Skill selection, scope selection, or invocation alone
authorizes no deletion, implementation, or delivery.
