# AI Repository Guidance

This nested `.ai` Git repository provides reusable Codex instructions, planning
and execution skills, independent utilities, and self-contained health checks.
[AGENTS.md](AGENTS.md) owns behavior and action boundaries.

## Setup

1. From your original project root (Git or unversioned), clone the workflow as
   `.ai/`.

   ```bash
   rtk git clone git@github.com:jayelemar/ai-workflow.git .ai
   ```

2. Open Codex in that project root and ask it to read and follow
   `.ai/.agents/skills/setup-local-codex/SKILL.md` directly. If local instructions
   are missing, the skill bootstraps them with one creation approval and continues
   setup in the same session. Read the [Codex setup guide](docs/codex-setup.md)
   before setup. If setup or dependency installation fails, follow
   [Codex Setup Recovery](docs/codex-setup-recovery.md).
3. Confirm the root has `AGENTS.override.md`, `.agents/skills/`, and
   `.codex/config.toml`. Setup preserves an existing root `AGENTS.md`. Restart
   Codex from the trusted project root and verify instruction routing and skill
   discovery. [Verify Setup](docs/codex-setup.md#verify-setup)
4. When a saved plan needs an isolated task workspace, run
   [$worktree-setup](.agents/skills/worktree-setup/SKILL.md) from the original
   project root.

After skill discovery is available, invoke
[$setup-local-codex](.agents/skills/setup-local-codex/SKILL.md) by name for root
setup or repair. To install manually after bootstrapping the local instructions,
run the command below from the same project root.

```bash
rtk proxy fnm exec --using=22.23.1 -- corepack pnpm@11.28.11 --dir .ai setup:codex
```

## Workflow

| Work type          | Use when                                                                                                                                | Artifact        | Review                   |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ------------------------ |
| Direct             | The outcome is bounded and understood                                                                                                   | None            | Self-review              |
| Standard planned   | Work is complex, ambiguous, cross-cutting, or lengthy                                                                                   | One living plan | Self-review              |
| Controlled planned | Authentication, authorization, payments, secrets, migrations, destructive behavior, or another named security or trust boundary changes | One living plan | Independent final review |

[Brainstorm](.agents/skills/brainstorm/SKILL.md) keeps exploration read-only until
an explicit `CREATE_PLAN` handoff, or an eligible simple fix uses `APPLY_FIX`.
Use `RECAP` anytime during the discussion for a chat summary. Questions and
clarifications can continue after the handoff choices appear.

[Teacher](.agents/skills/teacher/SKILL.md) starts only with `$teacher`. After
`START`, it prepares focused tests and shows the active task one step at a time.
Reply `DONE` to review your edits or `APPLY_STEP` to have Codex apply and review
the edits shown. Both choices run the focused tests. Ask questions or request a
different approach in plain language.

[AGENTS.md](AGENTS.md) owns execution, required evidence, and completion for
native Execute plan, `/goal`, and ordinary implementation requests. The
[Create Plan skill](.agents/skills/create-plan/SKILL.md) creates and refines plans;
[Plan Review](instructions/shared/plan-review.md) owns detailed review procedures.
No workflow state machine or companion status artifacts are maintained. Planned
execution records disposable local resources only when needed, under
[Task Resources](instructions/shared/task-resources.md). Skills
do not automatically chain actions or grant delivery, installation, or cleanup
authority.

Useful invocations:

```text
Fix the duplicate receipt import. Preserve existing authorization and run the focused receipt tests.

$brainstorm Explore this ticket.

RECAP

CREATE_PLAN

APPLY_FIX

$create-plan Save a plan for the requested change.

/goal Implement .ai/plans/example-change.md. Preserve its boundaries, keep the plan updated, run every required validation, and finish only when its definition of done is proven.

$worktree-setup plan: .ai/plans/example-change.md

$git-commit Prepare commits for these changes.

$pull-request

$show-summary

$setup-local-codex

$cleanup-worktree

$cleanup-sessions

$cleanup-storage

$manual-qa-checklist

$teacher
```

Use native Execute plan, `/goal`, or a normal request to implement a saved plan.
All follow the same execution rules; controlled work requires independent final review.
For a current-checkout plan, `$create-plan` gives you an execution prompt for
that checkout. For a worktree plan, it gives you a `$worktree-setup` command to
run from the original workspace. Run the setup handoff's tmux launcher to open
Codex with the task root's Full Access config, then paste the task-local
execution prompt into that session. Matching interrupted
setups can be resumed after Git and context verification. Setup finishes with
copied `.ai/`, `.agents/`, `AGENTS.override.md`, and the generated
`.codex/config.toml` excluded from application Git
status through repository-local rules shared by its worktrees. Tracked files
remain visible, and the nested `.ai` keeps its own Git status. Setup provides
verified isolation and selected context, without workflow health or dependency
installation; implementation handles dependencies and application validation. Finish or stop the
current Goal before starting another. Give each new outcome its own plan,
restate still-applicable decisions, and reference that new plan explicitly.

Before a main-checkout or worktree execution creates its first local Docker
resource, dedicated iOS simulator, or dedicated Android emulator, follow
[Task Resources](instructions/shared/task-resources.md). Initialize with the
original workspace/source plan and exact execution root, then pass its exact
`TASK_RESOURCES_CONTEXT` JSON to fixtures and other child commands. Worktree
setup carries the original source identity in its handoff. New worktree tasks
record resources at the task root. From the execution session, verify required
Docker or loopback access using the [startup checks](instructions/shared/task-resources.md#check-docker-and-loopback-access).
Planning and worktree-only setup create no resource artifact. Existing
parent-backed worktree plans that need resources run the
[parent-backed write check](instructions/shared/task-resources.md#existing-parent-backed-plans).

Before creating any workflow resource, including ordinary tasks without plans,
follow [Resource Naming](instructions/shared/resource-naming.md). New device
labels show project, source plan/task, and model, for example
`ExampleApp · wardrobe-gallery · iPhone 16 Pro`; runtime details stay in metadata.
Docker helpers generate descriptive names such as
`exampleapp-wardrobe-gallery-postgres-a1b2c3d4e5f6`. Existing resources keep their
names and stable identifiers. Names never replace ownership evidence.

When source-local instructions configure a descriptive project label, supply it
at resource initialization:

```bash
rtk proxy node '<source-workspace>/.ai/scripts/resources/task-resources.mjs' init --workspace '<source-workspace>' --plan '.ai/plans/<plan-name>.md' --root '<execution-root>' --project-name '<source-project-label>'
```

Init records the resolved `projectName` in the existing manifest. Without an
explicit or recorded label it uses the canonical source workspace basename.
Worktree handoffs retain that source label. Resume preserves a recorded label
and rejects conflicting explicit input; old manifests without it remain valid
under [Task Resources](instructions/shared/task-resources.md).

## Skills and Utilities

| Skill                                                              | Purpose                                                      |
| ------------------------------------------------------------------ | ------------------------------------------------------------ |
| [Brainstorm](.agents/skills/brainstorm/SKILL.md)                   | Explore ideas; then create a plan or apply an eligible fix   |
| [Create Plan](.agents/skills/create-plan/SKILL.md)                 | Create, revise, and review implementation plans              |
| [Worktree Setup](.agents/skills/worktree-setup/SKILL.md)           | Prepare native worktrees and independent task context        |
| [Git Commit](.agents/skills/git-commit/SKILL.md)                   | Organize and create authorized local commits                 |
| [Pull Request](.agents/skills/pull-request/SKILL.md)               | Preview a PR and publish after exact-preview approval        |
| [Show Summary](.agents/skills/show-summary/SKILL.md)               | Show a short, nontechnical summary in chat                   |
| [Setup Local Codex](.agents/skills/setup-local-codex/SKILL.md)     | Bootstrap instructions and install project-local Codex setup |
| [Cleanup Worktree](.agents/skills/cleanup-worktree/SKILL.md)       | Inventory and clean bulk-selected plans after confirmation   |
| [Cleanup Storage](.agents/skills/cleanup-storage/SKILL.md)         | Audit and approve local storage cleanup                      |
| [Cleanup Sessions](.agents/skills/cleanup-sessions/SKILL.md)       | Permanently clean Codex sessions past a chosen age           |
| [Manual QA Checklist](.agents/skills/manual-qa-checklist/SKILL.md) | Show numbered manual test steps and expected results         |
| [Teacher](.agents/skills/teacher/SKILL.md)                         | Teach the active task with optional per-step edits by Codex  |

Skills match ordinary requests and explicit `$skill-name` invocation. Local
setup requires a setup request; selected cleanup requires its complete inventory
and exact confirmation. `$cleanup-sessions` uses the supplied retention period
or asks how many days to keep. It inventories every local Codex profile, excludes
live sessions, and shows one summary with one exact confirmation for permanent
deletion. If the inventory changes, it asks for fresh approval only when the
refresh succeeds and finds eligible sessions. Read-only skill discovery and
instruction management are [independent prompts](prompts/README.md).

## Instructions and Repository Boundary

The ignored `instructions/index.md` routes only relevant guidance by affected
code and capabilities, combining application types for mixed work. Portable
principles live in `instructions/shared/`; reusable application guidance lives
in `mobile/`, `desktop/`, `web/`, and `server/`, with framework guidance nested
under its application type. Project paths, commands, and ownership belong in
ignored `instructions/local/`, including `local/architecture.md` and
`local/desktop.md`. These are ordinary instructions, without skill metadata or
discovery links.

The tracked [GitHub delivery instructions](instructions/shared/github-delivery.md)
own local CLI account selection. Instruction bootstrap includes their index
route, and `$setup-local-codex` repairs a missing route in an existing index.
Clones carry this guidance without relying on global Codex instruction files.

The nested `.gitignore` allowlists reusable source, including all five reusable
instruction roots. The router, local instructions, living plans, and legacy
records remain ignored and untracked. A Git parent must not track `.ai` paths.

## Cleanup

Ignored legacy records cannot authorize execution. Preserve them unless cleanup
is explicitly requested. Preview legacy cleanup from `.ai` with
`rtk proxy fnm exec --using=22.23.1 -- corepack pnpm@11.28.11 cleanup:local`;
use `--apply` only with explicit deletion authority. Its
[implementation](scripts/maintenance/cleanup-local.mjs) owns
containment checks and excludes the entire `plans/` tree, including linked,
hidden, and nested entries. It also preserves resource manifests, their containing
artifact directories, and the resource coordination lock, including malformed or
unresolved evidence. It never operates Docker or Simulator providers.

For selected plans, use [Cleanup Worktree](.agents/skills/cleanup-worktree/SKILL.md).
It shows validated direct plan names and accepts one cleanup scope:

```text
CLEAN_UP_ALL

CLEAN_UP_EXCEPT saved-outfit-details.md, platform-services-mobile.md

CANCEL
```

After scope is known, the utility shows one complete preview with selected and
preserved plans, worktrees, records, resources, retained branches, discarded
changes, and permanent data loss. Exact `PROCEED_CLEAN_UP` authorizes deletion
while the evidence stays valid. `CANCEL` leaves everything unchanged. Active
selected executions block deletion. A verified exclusion preserves its active
executions, resources, records, and worktrees. Material changes require a fresh
preview that identifies what changed. Size estimates may vary. After confirmation, resources are deleted before worktrees,
and plans/evidence last. Source checkouts, branches, runtimes, and shared/base
images survive. Failure or unexpected sharing keeps the plan and artifact for
recovery; see [Task Resources](instructions/shared/task-resources.md#recovery).

### Storage cleanup verification map

Run [Cleanup Storage](.agents/skills/cleanup-storage/SKILL.md) on macOS with
RTK and Python 3. It measures the APFS Data container and guides separately
confirmed cleanup of eligible generated files, download caches and virtual
devices. Docker inventory is report-only.

| State              | Expected outcome                                                                                     | Verification                                                                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Audit and rank     | APFS baseline, allocated sizes, ranked eligible entries and separate report-only estimates           | Compare diskutil, native SDK managers, simctl and local Buildx. Review unavailable providers and suppressed private output.              |
| Select and decide  | Current preview required for one exact confirmation. Skip and cancel preserve targets.               | Pinned `test:focused` runs the storage session and approval coverage.                                                                    |
| Remove and verify  | Exact target absent, neighbors preserved, APFS delta measured. A failure clears the remaining queue. | Pinned `test:focused` runs temporary-filesystem checks. Use separately approved disposable Android and iOS fixtures for native evidence. |
| Ambiguous provider | Missing dependencies, ownership, idle state or selector evidence blocks removal.                     | Pinned `test:focused` runs provider guard coverage. Verify installed tools and effective provider roots before native checks.            |

### Task resource verification map

| Entry/state                         | Expected result                                                                                                                                 | Verification / prerequisites                                                                                                                                                                                     |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worktree startup                    | The task-root config sets Full Access. Run required Docker and loopback checks before provisioning resources or launching browser tests.        | Check `/status`, `/permissions`, and applicable probes in the execution session. Client-managed rules apply. Existing parent-backed plans use `check-writes --full-access`.                                      |
| Main or prepared-worktree execution | First allocation initializes the plan's one authoritative manifest. Children receive exact context                                              | Original helper `init`, `--help`, and maintained `scripts/resources/store.test.mjs` and `providers.test.mjs`                                                                                                     |
| New resource naming                 | Provider-visible names contain source project/task and model or service; runtime metadata, reused names and ownership remain intact             | [Resource Naming](instructions/shared/resource-naming.md), `scripts/resources/naming.test.mjs`, provider/Compose/CLI tests, and native smoke; configured source label or workspace fallback                      |
| Selected cleanup / exclusions       | Validated names precede scope and one full selected preview. Active exclusions are preserved. `CANCEL` changes nothing.                         | Cleanup procedure, guidance regressions, original helper `inventory` with exact selected `--plan` arguments, and native Docker smoke with an active exclusion.                                                   |
| Confirmation evidence               | Material changes identify the blocking evidence and require renewed confirmation. Estimates alone keep confirmation valid.                      | `cleanup-confirmed`, manager and CLI tests for changed executions, manifests, provider evidence and estimates.                                                                                                   |
| Historical inventory                | A read-only pass lists each needed Docker kind once per verified daemon. Live records still require exact inspection and fresh mutation checks. | Provider/manager regressions for list completeness, live identity/attachments, removed records and exact-ID retry. Compare elapsed time and provider invocations on the same disposable historical/live fixture. |
| Failure / retry                     | Partial cleanup retains plan/artifact; exact-ID retry tolerates absence; shared images remain with evidence                                     | `reconcile`, `release`, and a fresh inventory under [recovery guidance](instructions/shared/task-resources.md#recovery); never infer ownership from names                                                        |
| Explicit resume                     | Ownership, provider identity and current use are checked before activation; provider changes block allocation                                   | Original helper `init --resume`, manager/store/CLI tests, and available matching local providers                                                                                                                 |
| Final file phase                    | Native absence is verified while the record is readable. Selected store locks protect worktree removal                                          | `withSelectionResourceLocks`, `verifyFileCleanupUnlocked`, manager filesystem regressions, and the cleanup procedure. Retain the original preview and successful cleanup result                                  |
| Normal tracked fixture teardown     | Only bound allocations are removed after verification; refusal cannot reach raw Docker fallback                                                 | `scripts/resources/disposal.test.mjs`, `fixtures.test.mjs`, `compose.test.mjs`, and the standalone native Docker harness                                                                                         |
| Fast repository verification        | Schema, record, provider-boundary, cleanup preservation, and guidance regressions pass                                                          | `rtk proxy fnm exec --using=22.23.1 -- corepack pnpm@11.28.11 --dir .ai health` and `rtk proxy fnm exec --using=22.23.1 -- corepack pnpm@11.28.11 --dir .ai test:focused`; installed pinned dependencies         |
| Real lifecycle evidence             | Disposable Docker, iOS, and Android creation, confirmed deletion, and preservation are verified                                                 | Explicit provider smoke with local Docker or the selected installed mobile runtime; mocked tests alone leave this unverified                                                                                     |

All provisioning code, dependencies, and verification live in `.ai`; no application
package or server checkout is required. CLI tests use arbitrary configuration
paths and standalone Docker operations. These checks cover resource lifecycle;
product authentication and application behavior remain outside this change.
No real provider call runs as part of a documentation check or worktree setup.

The explicit native harness is `scripts/resources/smoke.mjs`. From the original
workspace, run `rtk proxy node .ai/scripts/resources/smoke.mjs --docker --fixture-id <fresh-UUID>`
or pick the applicable mobile check below.

- For a disposable Docker network in a worktree-local store, use `rtk proxy node .ai/scripts/resources/smoke.mjs --docker --network-only --fixture-id <fresh-UUID>`.
- iOS uses `rtk proxy node .ai/scripts/resources/smoke.mjs --ios --fixture-id <fresh-UUID> --device-type <installed-device-type> --runtime <installed-iOS-runtime>`.
- Android uses `rtk proxy node .ai/scripts/resources/smoke.mjs --android --fixture-id <fresh-UUID> --device-profile '<installed-device-profile>' --system-image '<installed-SDK-package>'`. It boots one dedicated AVD, verifies ADB targeting and resumed execution, and checks that existing AVDs and installed SDK images are preserved after cleanup.
  Use `rtk proxy node .ai/scripts/resources/smoke.mjs --docker --ports-only --fixture-id <fresh-UUID>`
  to verify two simultaneous tasks receive distinct actual loopback ports and
  private Compose resources from the same fixed-port source configuration.
  Use `rtk proxy node .ai/scripts/resources/smoke.mjs --docker --recovery-only --fixture-id <fresh-UUID>`
  to interrupt disposable containers before startup and verify exact-ID recovery
  through reconciliation and bound disposal, including uninitialized network metadata.
  Select the device-testing platform first. These commands create and remove only
  their own disposable fixtures; they preserve evidence on failure. Record the
  chosen command and fixture UUID in the executing plan before running it.

## Checks

The independent package requires Node `>=22.13` and pins its toolchain. From
the containing workspace:

```bash
rtk proxy fnm exec --using=22.23.1 -- corepack pnpm@11.28.11 --dir .ai --ignore-workspace install --frozen-lockfile --prod=false
rtk proxy fnm exec --using=22.23.1 -- corepack pnpm@11.28.11 --dir .ai health
rtk proxy fnm exec --using=22.23.1 -- corepack pnpm@11.28.11 --dir .ai health:full
rtk proxy fnm exec --using=22.23.1 -- corepack pnpm@11.28.11 --dir .ai test:focused
```

Dependency installation enables Husky hooks in this nested repository. Each hook
selects Node `22.23.1` through `fnm`, then its pinned Corepack pnpm 11 release.
The checked-in pnpm policy explicitly denies `esbuild` lifecycle scripts; the
workflow test runtime does not require that script.
Before a commit, the hook runs `health` for source, routing, configuration, and
formatting checks. Before a push, the hook starts the pre-push script directly
with pinned Node. Static health checks
always run, and changed files across every pushed ref select the affected test
suites.
Ordinary skills and documentation run the fast guidance tests. Setup code and
the setup reference run setup regressions; worktree setup instructions run
the worktree regressions, including executable Markdown. Hook and health
changes run their respective tests. For each distinct outgoing commit, the hook
selects tests from that commit's remote comparisons and runs checks in a
temporary detached checkout. It copies only the ignored instruction inputs
and explicitly linked local files needed by health. It rejects active checkout
filters and other attributes that would change committed bytes before writing
the checkout files, and preserves committed symlinks. It checks parent-index
isolation in the original workspace and runs checks with the pinned Node and
installed formatter directly.
Staged and unstaged changes stay in the developer's checkout.
The launcher loads its own instruction context helpers and runs the outgoing
health script from the detached checkout.

New remote refs, unavailable comparison commits, unknown file types, toolchain
changes, and direct invocation without Git's ref input fall back to the full
suite. Ref deletions still run static health. A push with no outgoing refs
skips verification. This selection reduces routine
push time; it does not run every regression on every push. Use
`rtk proxy fnm exec --using=22.23.1 -- corepack pnpm@11.28.11 --dir .ai health:full`
for explicit comprehensive validation. The hook uses the outgoing lockfile and
the package store resolved from the source checkout. It installs development
dependencies with offline resolution and lifecycle scripts disabled. The store
lookup uses the pinned pnpm release and resolves relative store settings from
the source checkout without loading its working-copy manifest.
Dependency install output stays inside the detached checkout.
Install uses the outgoing pnpm workspace settings when a workspace manifest is
committed. The hook limits workspace discovery to the checkout's root project
and requires the committed `pnpm-lock.yaml`.
If a runtime or dependency is missing, run the preparation command printed by
the hook and retry. If the manifest and lockfile differ, regenerate and commit
the lockfile before retrying. Each check reports the outgoing commit. A failed check
stops the Git operation. Validation runs locally.
Keep the ignored `instructions/index.md` current when instructions change.

Health can also run anywhere with
`rtk proxy fnm exec --using=22.23.1 -- node /absolute/path/to/.ai/scripts/maintenance/health-check.mjs`
(add `--full` for full checks). It validates tracked source, contained
instruction routes, and `.codex/config.toml` syntax and documented field types
using a pinned TOML parser; errors omit config excerpts. Static checks do not
prove model availability, account permission, or client support.

Health also validates local Markdown links and images in `AGENTS.md`, `README.md`,
skills, docs, instructions (including ignored local/index files), and prompts.
Inline and reference-style destinations resolve relative to their document;
leading-slash paths resolve from the workflow root. Query strings are ignored
for path lookup, and URL-encoded paths and fragments are decoded. Files and
directories must exist. Fragments targeting Markdown files must match a generated
heading ID, including formatted headings, setext headings, and duplicate suffixes.
Markdown parsing reuses the installed Prettier plugin, so code examples, nested
fences, inline code, and comments do not introduce links or headings.

Diagnostics identify the source file and line plus the missing target or heading,
without query values or source excerpts. Default health, pre-commit, and pre-push
all include this check. It remains offline and read-only: external URLs, links
outside this repository (including symlinks to sibling application files), and
ignored runtime-data roots such as `plans/` and `artifacts/` are excluded.
Fragments on non-Markdown targets and raw HTML links are not inspected. Markdown
fragments must name generated headings; custom HTML anchors are not recognized.
Valid references do not prove the documented behavior is correct;
use the relevant tests and review evidence for that. Documentation commands are
never executed by the reference check.

### Skill authoring validation

The skill-creator Python validator requires PyYAML. To recreate its local
environment, run from the `.ai` directory with Python 3 and pip available:

```bash
python3 -m venv .venv-skill-validator
.venv-skill-validator/bin/python -m pip install -r scripts/maintenance/requirements-skill-validator.txt
```

Then use that environment's Python to run `scripts/quick_validate.py` from the
installed `skill-creator` skill, passing the skill directory to validate. For
example, replace `<skill-creator-directory>` with its installed location:

```bash
.venv-skill-validator/bin/python "<skill-creator-directory>/scripts/quick_validate.py" .agents/skills/manual-qa-checklist
```

The pinned [dependency file](scripts/maintenance/requirements-skill-validator.txt)
is reusable source. `.venv-skill-validator/` remains ignored local data and is
recreated on each machine. PyYAML is needed only for this validator; normal skill
use and the Node health checks do not require it.
