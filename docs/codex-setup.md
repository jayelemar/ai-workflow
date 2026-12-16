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

The setup utility validates sources, outputs, ancestors, routing, and excludes
before any managed writes. Stop when preflight reports a conflict. Preserve
root and custom guidance and valid outputs. Do not force, merge, or overwrite
automatically, broaden ignores, or bypass preflight.

Report the command output, exit status, and any partial writes the utility
identifies. Setup succeeds only on exit 0. If setup or dependency installation
fails, follow [Codex Setup Recovery](codex-setup-recovery.md) before retrying.

## Runtime Configuration

The repository `.codex/config.toml` selects Full Access for trusted sessions
and sets their model and subagent defaults. Project setup copies this file to
the containing workspace. Worktree setup copies it to the task root where the
application does not already track a config. Restart Codex from the trusted
project root. Higher-priority runtime settings and managed policy still apply.
See [project configuration](https://learn.chatgpt.com/docs/config-file/config-advanced).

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

Native discovery and configuration references:
[skills](https://learn.chatgpt.com/docs/build-skills),
[app-server skills](https://learn.chatgpt.com/docs/app-server),
[instruction sources](https://learn.chatgpt.com/docs/agent-configuration/agents-md).
