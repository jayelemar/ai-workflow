---
name: worktree-setup
description: Prepare isolated native Git worktrees and task-local plan context for a living implementation plan. Use when the user asks to prepare a worktree execution environment for a plan; do not use for implementation, worktree cleanup, commits, or publication.
---

# Worktree Setup

Create or safely resume isolated native Git worktrees for one living plan. This utility prepares
an execution environment only. It does not implement the plan, start `/goal`,
stage or commit changes, copy secrets, or create workflow state. It also creates
a task-local copy of the workflow and documentation context needed to execute
the plan from the prepared task root.

Use for a request to prepare worktrees, including a direct invocation:

```text
Use $worktree-setup, plan: .ai/plans/<plan-name>.md
```

Selecting this skill grants no authority for implementation, dependency or
environment setup, staging, commits, publication, or cleanup.

Optional inputs may provide repository mappings, local base refs, or a branch
name when the plan does not establish them clearly:

```text
repositories: app=frontend, api=admin-api
bases: app=origin/staging, api=origin/staging
branch: feat/<plan-name>
```

## Read and resolve

1. Read a readable regular root `AGENTS.md` when present, then
   `.ai/AGENTS.md`, `.ai/instructions/index.md`, the complete living plan, and
   only the repository instructions relevant to setup. Preserve custom root
   guidance and custom overrides; an override must explicitly route to root
   `AGENTS.md` when present, then `.ai/AGENTS.md` and the instruction index.
2. Resolve the workspace as the directory containing `.ai/`. Require the plan
   to be a readable regular file under `.ai/plans/`, reject absolute paths,
   traversal, and symlink escapes, and derive a safe kebab-case plan name from
   its filename. Retain this canonical original workspace and source-relative
   plan path for the execution handoff; a copied `.ai/` is not the resource
   authority.
   Read [Resource Naming](../../../instructions/shared/resource-naming.md) and
   retain any source-local descriptive project label for future
   `init --project-name` input. Otherwise retain the canonical source workspace
   basename; never substitute the task-root basename. This label does not alter
   worktree paths or the tmux session naming below.
3. Resolve each repository from an explicit invocation mapping or a repository
   root clearly named by the plan. Infer the workspace Git top level when every
   plan-owned path clearly belongs to it. Each root must be relative to the workspace,
   contained by it, and resolve to a distinct Git top level. Stop and ask for
   the smallest missing mapping when ownership is ambiguous; never guess a
   repository from a task description alone.
4. Use an explicitly supplied local base ref for a repository. Otherwise use
   that repository's current `HEAD`. Record the exact base commit internally.
   Do not fetch, pull, or silently substitute another ref.
5. Accept any explicitly supplied safe Git branch name validated with
   `git check-ref-format --branch`. Otherwise use `fix/<plan-name>` for clear bug fixes and
   `feat/<plan-name>` for other work. Separate repositories may use the same
   branch name because their refs are independent.
6. Derive `<project-title>` from the current workspace directory name,
   normalized to safe kebab-case. Use the safe `<plan-name>` as the task title.
   Use `<project-title> <plan-name>` as the single tmux session name for the
   task, regardless of how many repositories it contains. Resolve the project
   title for each invocation; never hard-code a particular project's name.
   Quote the complete session name in shell commands so the space is preserved.

## Layout and required references

Use `<workspace>/.worktrees/<plan-name>/` as `<task-root>`:

| Repositories | Task root              | Native worktree targets                              |
| ------------ | ---------------------- | ---------------------------------------------------- |
| One          | Native Git worktree    | `<task-root>`                                        |
| Multiple     | Coordination directory | `<workspace>/.worktrees/<plan-name>/<repository-id>` |

Keep repository IDs unique and safe. Reserve `.ai`, `.agents`, `docs`,
`AGENTS.md`, and `AGENTS.override.md` for control context. In multiple-repository
setups, repository files belong only in their native child worktrees.

Before selecting context or creating worktrees, read and follow
[context-selection.md](references/context-selection.md). Before mutation and
again during verification, read and follow
[worktree-checks.md](references/worktree-checks.md). These references own the
required inventories, exclusions, routing, collision checks, source preservation,
and destination evidence. Keep checks and inventories internal on success.

## Prepare in order

After context selection and every repository and context preflight pass:

1. Reuse only existing targets proven compatible by `worktree-checks.md`.
   For a missing single-repository target, create only the `.worktrees/` parent if needed; do not
   create the task root before `git worktree add`. For multiple repositories,
   create the coordination task root first.
2. For each missing repository target, run the equivalent of:

   ```bash
   rtk git -C '<source-root>' worktree add -b '<branch>' '<target>' '<base-commit>'
   ```

   Never use `-B`, `--force`, or detached application worktrees. Reuse branches
   only through the verified matching worktree; never attach an existing branch
   to a missing target. Verify
   registration, top-level path, branch, exact base commit, and clean status
   before copying control context.

3. Read and execute the canonical
   [context-copy procedure](references/context-copy.md), using absolute
   `workspace`, `task_root`, `workflow_head`, and the three preflighted arrays.
   Recheck containment, types, exclusions, and source stability immediately
   before running. It owns independent cloning, the exact-file overlay,
   source-deletion handling, and all managed relative task-local skill links.
   It also installs local Git excludes for copied control context in a
   single-repository worktree and verifies that untracked context is hidden.
   Do not duplicate its mechanics or copy source project-root skill links.
4. Complete destination verification in `worktree-checks.md`, including actual
   structural fidelity and isolation, and recheck every source and prepared
   checkout. Routine setup requires no dependency installation, package manager,
   network access, or default/full workflow health. At the start of execution,
   require [toolchain readiness](references/toolchain-setup.md) in each
   prepared checkout before development begins. The context-copy procedure's
   Node prerequisite belongs to the workflow itself. Creating worktrees does not
   authorize secret copying or dependency installation. Do not initialize a
   resource record, provision devices, or start containers during setup. Carry
   source identity in the handoff under
   [Task Resources](../../../instructions/shared/task-resources.md); the future
   execution initializes only immediately before its first resource allocation.
   New worktree plans start with ordinary worktree permissions and use the
   client's command approvals. Identify explicitly required local Docker and
   local browser checks from the plan for the execution handoff. The future
   session runs these checks under [Worktree startup](../../../instructions/shared/task-resources.md#worktree-startup).
   Include the scoped startup procedure only for an existing parent-backed
   plan that needs tracked resources. Setup makes no access claim for a future
   session.

If any creation, copy, or verification fails after mutation begins, preserve
partial state and stop. Do not roll back, mutate sources, or clean up.

## Output

Successful setup returns exactly two fenced code blocks: first `text`, then
`bash`. No headings, status report, extra success narrative, or automatic
execution. Resolve every placeholder to a concrete value; quote shell values.

The first block is one exact ready-to-copy execution prompt. Include the
absolute task-local plan path and an explicit repository-ID-to-absolute-worktree-
path mapping for every repository, even for one repository. Never refer to paths
"reported above." Include relevant source-work limitations from verification.
Include the absolute task root as the Codex startup directory in both layouts.
Require effective workspace permissions and command approvals at startup using
[Worktree startup](../../../instructions/shared/task-resources.md#worktree-startup).
Replace `<required-startup-checks>` with the Docker connectivity check
when the plan explicitly requires local Docker,
and the loopback check when the plan explicitly requires local browser testing.
Require the applicable checks in the executing session before resource tracking
initialization or the affected tests, including for browser-only plans. Omit both checks when neither is required.
Include the canonical absolute original workspace, exact source-relative plan,
and absolute original helper path. Require task-local execution to use that
original helper. It initializes immediately before the first resource and passes its exact JSON
context to every resource-creating child. Include the resolved source project
label and require `init --project-name` to receive it, preserving any already
recorded label under Task Resources. Keep new resource records under the task
root and the original workspace read-only throughout execution. For an existing
parent-backed plan that needs resources, include `check-writes` at startup with
the exact source workspace, source plan, and execution root. Follow the
[parent-backed startup procedure](../../../instructions/shared/task-resources.md#existing-parent-backed-plans).
Require the toolchain readiness reference before development in each prepared
checkout. Execution owns application validation. Require
[Hook verification](../../../instructions/shared/delivery-hygiene.md#hook-verification)
before commits or pushes in the execution handoff.
For controlled work, require the plan's independent final review before finishing:

```text
/goal Implement <task-root>/.ai/plans/<plan-name>.md. Start Codex at <task-root> and verify the session's workspace permissions and command approval policy following .ai/instructions/shared/task-resources.md#worktree-startup. Use these prepared worktrees for all plan-owned edits: <repository-id>=<absolute-worktree-path> (repeat for every repository). Before development in each prepared checkout, follow .ai/.agents/skills/worktree-setup/references/toolchain-setup.md. Preserve the plan's boundaries, keep it updated, run every required validation, and finish only when its definition of done is proven. <required-startup-checks> If a required startup check still fails after the prescribed retry or its approval is denied or unavailable, stop before `init`, provider creation, or the affected tests. Name the blocked capability and report the recovery from Worktree startup. Original workspace: <source-workspace>. Keep it read-only subject to any existing parent-backed resource grants. Source plan: .ai/plans/<plan-name>.md. Source project label: <source-project-label>. For tracked resources, invoke the original helper at <source-workspace>/.ai/scripts/resources/task-resources.mjs using --workspace '<source-workspace>', --plan '.ai/plans/<plan-name>.md', and --root '<task-root>'. Initialize only before the first allocation, adding --project-name '<source-project-label>' and preserving any recorded label. Pass its exact TASK_RESOURCES_CONTEXT JSON to every resource-creating child. New resource records stay under the task root. Verify hooks before commits or pushes following .ai/instructions/shared/delivery-hygiene.md#hook-verification. Delivery requires separate explicit authorization.
```

The second block is the single two-pane launcher below, printed without starting
it. Use plain `tmux`, without an RTK prefix or wrapper. Keep both panes at the
task root, the 67% horizontal split, and one session for multiple repositories.
Single-repository commands run directly at the root; multiple-repository commands
must explicitly select or enter the intended child by repository ID.
For ordinary startup, the first pane is a shell. Start Codex from that pane
using the Worktree startup instructions and paste the first block into that
session. Preserve custom config and use the client's approved policies.
For an existing parent-backed plan that needs tracked resources, start the
scoped local Codex CLI session in the first pane by inserting these arguments after
`-c '<task-root>'` and before the first `\;` in the launcher below.
Use `-- rtk proxy fnm exec --using=22.23.1 -- node '<source-workspace>/.ai/scripts/resources/task-resources.mjs' launch-codex --workspace '<source-workspace>' --plan '.ai/plans/<plan-name>.md' --root '<task-root>'`
as separate arguments. The second pane remains a shell. For a custom or
managed client, open the existing task root with that client's approved
scoped policy and use the first block as the execution prompt.

```bash
tmux new-session -s '<project-title> <plan-name>' -c '<task-root>' \; split-window -t '<project-title> <plan-name>:' -h -p 67 -c '<task-root>'
```

Blocked or partial setup returns only `Error:` with every independently discoverable
concrete blocker and `Fix:` with its smallest corrective action. Add `Created:` listing paths and
branches only when partial creation occurred. Emit neither the `/goal` prompt nor
the tmux launch command. Required scope or authorization questions remain allowed
when the request does not resolve them.
