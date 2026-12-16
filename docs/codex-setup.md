# Codex Setup

Codex checks `AGENTS.override.md` before `AGENTS.md` in each workspace
directory. The nested [AGENTS.md](../AGENTS.md) owns execution behavior for native Execute plan, `/goal`, and ordinary
requests. It routes plan creation to `.ai/.agents/skills/create-plan/SKILL.md`.

## Run Setup

The local `instructions/index.md` and `instructions/local/architecture.md`
are ignored by Git and absent from a fresh clone. The
[setup skill](../.agents/skills/setup-local-codex/SKILL.md) handles missing files through
[Create or Update Instructions](../prompts/manage-instructions.md) in bootstrap
mode, then continues installation after its creation approval and validation.
Existing valid instructions are preserved. Before skill discovery is installed,
ask Codex to read and follow `.ai/.agents/skills/setup-local-codex/SKILL.md`
directly; afterward use `$setup-local-codex`. For manual CLI setup, complete that
bootstrap first if either file is missing; the utility requires a nonempty index
and does not discover or generate project instructions.

The tracked [GitHub delivery guide](../instructions/shared/github-delivery.md)
ships with every clone. Bootstrap includes a `Load` route to
`shared/github-delivery.md` in the local index; the setup skill adds that route
when an existing index lacks it, preserving other guidance. The generated
override routes through `.ai/AGENTS.md` and this index. No global Codex instruction
files are required for GitHub account selection.

Run only after an explicit local setup request, from the containing project root (Git or unversioned):

```bash
rtk proxy fnm exec --using=22.23.1 -- corepack pnpm@11.28.11 --dir .ai setup:codex
```

From `.ai`, the equivalent is `rtk proxy fnm exec --using=22.23.1 -- corepack pnpm@11.28.11 setup:codex`.
After instruction bootstrap, delegate all installation mutation, preflight, and validation to the
[setup utility](../scripts/setup/agents-override.mjs). Do not add independent
installation filesystem, Git, or workflow-stage logic.

## Installed Files

The utility preserves readable regular root `AGENTS.md` bytes and tracking
state, and installs these project-local outputs:

| Output                               | Behavior                                                                                                                         |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `AGENTS.override.md`                 | Routes root guidance first when present, then `.ai/AGENTS.md` and `instructions/index.md`; also covers root guidance added later |
| `.agents/skills/brainstorm`          | Relative link to `../../.ai/.agents/skills/brainstorm`                                                                           |
| `.agents/skills/create-plan`         | Relative link to `../../.ai/.agents/skills/create-plan`                                                                          |
| `.agents/skills/worktree-setup`      | Relative link to `../../.ai/.agents/skills/worktree-setup`                                                                       |
| `.agents/skills/git-commit`          | Relative link to `../../.ai/.agents/skills/git-commit`                                                                           |
| `.agents/skills/pull-request`        | Relative link to `../../.ai/.agents/skills/pull-request`                                                                         |
| `.agents/skills/show-summary`        | Relative link to `../../.ai/.agents/skills/show-summary`                                                                         |
| `.agents/skills/manual-qa-checklist` | Relative link to `../../.ai/.agents/skills/manual-qa-checklist`                                                                  |
| `.agents/skills/cleanup-worktree`    | Relative link to `../../.ai/.agents/skills/cleanup-worktree`                                                                     |
| `.agents/skills/cleanup-storage`     | Relative link to `../../.ai/.agents/skills/cleanup-storage`                                                                      |
| `.agents/skills/cleanup-sessions`    | Relative link to `../../.ai/.agents/skills/cleanup-sessions`                                                                     |
| `.agents/skills/teacher`             | Relative link to `../../.ai/.agents/skills/teacher`                                                                              |
| `.agents/skills/setup-local-codex`   | Relative link to `../../.ai/.agents/skills/setup-local-codex`                                                                    |
| `.codex/config.toml`                 | Byte-exact snapshot of `.ai/.codex/config.toml`, currently the only canonical config content                                     |

The `.agents/`, `.agents/skills/`, and `.codex/` containers are real directories.
When the parent is a Git repository, only the override, managed skill links,
and config file receive exact parent local Git excludes. Unversioned parents
install the same outputs without creating Git metadata or ignore files.
Tracked ignore files, custom skills, other `.codex/` files,
global/user config, authentication files, and runtime state remain untouched.
Source skills remain in `.ai`; no global skills are installed. Valid outputs
are reused unchanged on repeated setup. Source config changes do not update an
installed snapshot automatically: an identical regular file is reused; a
differing config stops all setup before writes for explicit resolution.

## Existing Installations and Skill Renames

Run the setup command above to install the current skill links and retire
previously generated links, including `show-plan-progress`, `worktree-cleanup`,
and `record-demo`. Only untracked symlinks with the exact old generated relative
target are removed, even if the source has been removed. Setup verifies new
outputs before removing old links. Custom entries, wrong links, tracked paths,
and case aliases stop setup before writes; resolve them explicitly. Existing
Git excludes remain intact, and only exact new excludes are appended.
Retries reuse valid new links and finish any remaining legacy-link removal.
Historical plans and prepared task roots are not rewritten. Recreate prepared
execution environments when they need the renamed workflow.

## Custom Instruction Routing

A custom override is preserved byte-for-byte only when this exact block occurs
once as active Markdown, outside code fences and enclosing HTML comments:

```md
<!-- ai-workflow-routing:start -->

Read and follow `AGENTS.md` first when it exists in this workspace root.
Then read and follow `.ai/AGENTS.md` before starting work.
Use `.ai/instructions/index.md` to load only instructions relevant to the request.
<!-- ai-workflow-routing:end -->
```

Custom rules may surround the block; LF and CRLF are accepted without rewriting.
Missing, changed, repeated, or inactive blocks fail before writes. Add the block
while preserving guidance, then retry. Only the exact previous generated
template is upgraded automatically; similar prose or added custom text is never
automatically rewritten. Accepted overrides and exact excludes remain unchanged.

## Conflicts and Recovery

Whole-operation preflight validates sources, outputs, ancestors, routing, and
excludes before managed writes. Stop and resolve the reported condition without
discarding root/custom guidance; never force, merge, or overwrite automatically.
Do not broaden ignores or bypass preflight.

- Reject tracked managed outputs, tracked overrides, symlink/non-regular
  instruction targets, defined legacy Codex conflicts, missing sources, unsafe
  ancestors, and conflicting files, directories, dangling or wrong links. Only
  links to the exact expected local source are reusable.
- Check tracked managed paths case-insensitively on every filesystem, including
  tracked aliases and contents deleted locally. A matching target does not make
  a tracked alias reusable. Existing outputs and ancestors must have directory
  listings' exact canonical spelling. Preserve case aliases for resolution;
  never broaden excludes or change `core.ignorecase` to hide them.
- Reject tracked files or submodules at `.agents`, `.agents/skills`, or `.codex`,
  including uninitialized submodules and entries deleted locally. Output
  ancestors must belong to the parent's canonical Git-directory identity and
  contain no nested Git metadata; reported worktree root alone is insufficient.
  Preserve unrelated skill repositories.
- Reject project roots and output containers inside private or shared common
  Git metadata, including separately configured Git directories. Ordinary
  linked worktrees outside metadata are supported.
- Unexpected write failures must report partial writes. Preserve unrelated
  content, resolve the reported conflict, and retry; non-zero exit is no success.

Report actual command output and exit status. Never claim success after a
non-zero result.

Without a Git parent, setup installs and verifies the same outputs while skipping
parent tracking and exclude operations. The setup source still uses an
independent `.ai` Git repository. Existing output containers
must remain real directories without nested Git metadata. Broken Git metadata,
Git metadata directories, and a parent inside another worktree still stop setup
before writes. Run setup at the coordination root, not in a child application
repository.

### Sandbox Permission and Network Failures

Use this recovery when setup or dependency installation reports:

| Signal                                                                  | What to check                                                                                                |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `EPERM: operation not permitted` while creating `.agents` or `.codex`   | The active Codex permission profile may protect these paths even when the workspace is writable.             |
| `ENOTFOUND` for `registry.npmjs.org` or package fetch failures          | Check command network access and host DNS/connectivity; this error alone does not establish a sandbox cause. |
| An escalation request is rejected because `sandbox_approval` is `false` | The active approval policy disables sandbox approval requests before a reviewer can evaluate the command.    |
| `ERR_MODULE_NOT_FOUND` for a workflow dependency such as `smol-toml`    | Dependency installation did not finish; restore dependency access before running health checks.              |

The operator controls session permissions; editing the setup skill or generated
project config cannot grant permissions to the running task. For the protected
path behavior, see [Codex approvals and security](https://learn.chatgpt.com/docs/agent-approvals-security).

1. Preserve the existing bootstrap files and every partial write reported by
   setup. For example, `AGENTS.override.md` may already exist when creating
   `.agents` fails. Do not delete valid outputs or manually create replacement
   links; the utility reuses valid outputs on retry.
2. Allow the specific blocked operations through the client's permission controls.
   For an interactive CLI session, start from the containing project root:

   ```bash
   rtk proxy codex --sandbox workspace-write --ask-for-approval on-request -c 'approvals_reviewer="user"'
   ```

   Ask that session to finish `$setup-local-codex` and approve the dependency
   installation and protected-directory writes when requested. Before skill
   discovery works, give it `.ai/.agents/skills/setup-local-codex/SKILL.md`
   directly. If approvals are unavailable, run the documented commands in an
   operator terminal. An operator may also temporarily select Full Access for
   this setup in a trusted project, then restore the usual permissions afterward.
   Managed restrictions require the administrator's approval; a chat message
   does not override them.

3. Follow [the dependency installation procedure](../README.md#checks), then
   rerun the command in [Run Setup](#run-setup). If package requests also fail
   in the operator terminal, resolve host DNS, proxy, or registry connectivity
   before retrying. Keep dependency build-script policy intact; an ignored
   `esbuild` script is intentional under the documented workflow policy. Report
   any non-zero installation result separately from subsequent setup results.
4. Confirm setup exits 0 with `Local AGENTS override setup verified.`, then run:

   ```bash
   rtk proxy fnm exec --using=22.23.1 -- corepack pnpm@11.28.11 --dir .ai health
   ```

   Expect exit 0 and `PASS .ai health check`. In an unversioned parent,
   `Git excludes: skipped (parent workspace is not a Git repository)` and
   `SKIP parent .ai index isolation: not applicable` are expected. Finally follow
   [Verify Setup](#verify-setup) in a fresh client to establish native discovery
   and instruction routing.

## Runtime Configuration

The repository `.codex/config.toml` selects Full Access for trusted sessions
and sets their model and subagent defaults. Project setup copies this file to
the containing workspace. Worktree setup copies it to the task root where the
application does not already track a config. Restart Codex from the trusted
project root. Higher-priority runtime settings and managed policy still apply.
See [project configuration](https://learn.chatgpt.com/docs/config-file/config-advanced).

## Subagent Roles and Dispatch

Use subagents for bounded research or implementation when delegation materially
helps, and for required independent review. Keep small tasks in the parent.
Use these defaults unless the user explicitly requests another runtime.

| Role       | Model         | Reasoning effort | Assignment                         |
| ---------- | ------------- | ---------------- | ---------------------------------- |
| `scout`    | `gpt-6-luna`  | `high`           | Read-only exploration and research |
| `builder`  | `gpt-6.2-sol` | `medium`         | Implementation and focused fixes   |
| `reviewer` | `gpt-6.2-sol` | `xhigh`          | Read-only independent review       |

- Select `high` for the builder when the assignment includes finding an unclear
  root cause or resolving conflicting behavior across components. If a Medium
  builder uncovers a deeper issue that needs High, start a fresh builder with
  the relevant findings and explicit ownership of the remaining work.
- Inspect the exposed `spawn_agent` schema before spawning. Pass the full
  `model` and selected `reasoning_effort` explicitly for each role. The audited
  runtime requires `fork_turns: "none"` to override the model or effort.
  `"all"` inherits the parent's runtime. Use the fork modes supported by the
  current client and leave numeric fork depth unspecified.
- With no inherited history, give the agent the repository, relevant instruction
  paths, bounded assignment, expected result, and exclusive write ownership.
  Specify no edits for research or review assignments.
- Set `task_name` to `<role>_<model_family>_<reasoning_effort>_<purpose>`.
  Derive `model_family` from the model ID's last hyphen-delimited component and
  use a short lowercase snake-case purpose. Use the actual model and effort in
  the name, including user overrides. Examples include `scout_luna_high_auth_map`,
  `builder_sol_medium_form_fix`, `builder_sol_high_sync_investigation`, and
  `reviewer_sol_xhigh_auth_review`.
- Include the task name, full model ID, and effort in the spawn message along
  with the assignment and write ownership. Reuse a scout or builder only for the
  same bounded assignment and file ownership. Use a fresh name when the work or
  runtime changes. Use a fresh reviewer when the review scope materially changes.
- If the requested model, effort, or spawn override is unavailable, stop that
  delegation and report the limitation. Do not silently substitute or inherit
  another runtime, mislabel it, or claim verification in an untested client.

## Verify Setup

After setup, verify in a fresh client:

1. Inspect `/skills`, or read-only app-server `skills/list` with the project
   root in `cwds` and `forceReload: true`. Confirm `create-plan`,
   `worktree-setup`, `git-commit`, `pull-request`, `show-summary`, `cleanup-worktree`, `teacher`,
   `cleanup-sessions`, `cleanup-storage`, `setup-local-codex`, `manual-qa-checklist`, and `brainstorm`
   are enabled and resolve to this project's source. File inspection alone does
   not prove native discovery.
2. Ask for instruction sources; verify root-first routing. Plan creation loads
   `.ai/.agents/skills/create-plan/SKILL.md`; saved-plan execution follows
   `.ai/AGENTS.md` without invoking the planning skill.
3. Prepared worktrees must recreate links against their own independent `.ai`
   copy in both layouts, never the source workspace.
4. For delegation, follow [Subagent Roles and Dispatch](#subagent-roles-and-dispatch).
   Compare accepted spawn arguments with the role/name/model/effort and record
   only exposed runtime metadata. Requested settings alone do not independently
   prove the execution model or support in another client.

Native discovery and configuration references:
[skills](https://learn.chatgpt.com/docs/build-skills),
[app-server skills](https://learn.chatgpt.com/docs/app-server),
[instruction sources](https://learn.chatgpt.com/docs/agent-configuration/agents-md).
