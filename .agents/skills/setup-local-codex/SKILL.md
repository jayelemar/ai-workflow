---
name: setup-local-codex
description: Set up or repair project-local Codex instructions, configuration, and managed skill links, including missing-instruction bootstrap. Use when the user requests local Codex setup; preserve custom configuration and guidance.
---

# Setup Local Codex

Run only when the operator explicitly requests local project instruction setup.
Run from the original project root containing `.ai/`. This workspace supplies
the instruction routing and context for later worktree setup.

1. Read and follow [Codex Setup](../../../docs/codex-setup.md), including its
   preservation and preflight requirements.
2. If `.ai/instructions/index.md` or
   `.ai/instructions/local/architecture.md` is missing, read and follow
   [Create or Update Instructions](../../../prompts/manage-instructions.md) in bootstrap mode.
   Preserve valid existing instructions and use its single creation preview and
   approval. After creating and validating the approved files, continue this
   setup in the same session; do not require a separate prompt invocation.
   If both files exist, continue directly.
3. Ensure `.ai/instructions/index.md` has a `Load` route to
   `shared/github-delivery.md` before GitHub repository checks, authentication
   troubleshooting, pushes, or pull-request actions. Add a missing route to an
   existing index without replacing its valid routes or local guidance. The
   tracked guide is shipped with this workflow; do not create global Codex
   instruction files or depend on a machine-specific instruction directory.
4. Run the documented setup command from the containing project root.
5. If setup or dependency installation fails, follow
   [Codex Setup Recovery](../../../docs/codex-setup-recovery.md) and report the
   failure and any partial writes.
6. Report actual command output, exit status, and the remaining restart and
   verification steps from the guide.
