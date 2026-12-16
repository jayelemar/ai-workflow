# AGENTS.md

This file is the behavioral authority for work that uses the `.ai` repository.

## Scope

For bounded, understood requests, inspect, implement, validate, and report
without creating workflow artifacts. Load only the relevant guidance from
`.ai/instructions/index.md`, including when working from a plan.

For brainstorming, use `.ai/.agents/skills/brainstorm/SKILL.md`. Its read-only
discussion and explicit planning gate take precedence over the planning rules
below while brainstorming is active.

Use `.ai/.agents/skills/create-plan/SKILL.md` to create, revise, or review a plan.
Prepare one living plan before complex, ambiguous, cross-cutting, or long-running work.
A change to authentication, authorization, payments, secrets, migrations,
destructive behavior, or another named security or trust boundary requires a
controlled plan and independent final review. Name the changed contract to
establish whether controlled review applies.

## Sources of Truth

The request and living plan define desired behavior. The codebase provides
current behavior, facts, and constraints. Validation and the actual diff show
what was implemented. Stop for a decision when these sources materially conflict.

## Working Rules

- Inspect evidence and make the smallest complete change. Add mechanisms or
  architectural constraints only for a concrete requirement or demonstrated
  failure that simpler existing mechanisms cannot address.
- Preserve unrelated work and dirty-tree changes. Fix what the request requires
  and reuse existing authorization. Explain a blocking scope expansion and get
  approval before proceeding. Finish authorized work before proposing optional
  refactors, cleanup, or enforcement. Give the location, evidence, smallest
  correction, and impact. Get explicit approval before applying the proposal
  and report any approved cleanup.
- Write readable, strongly typed code with consistent naming. Check existing
  patterns against current contracts and rules before reuse. Replace a pattern
  based on defects, broken contracts, or obsolete APIs. Prefer narrow APIs,
  types, and lint enforcement. Keep application rules in the owning application.
- For recurring corrections, inspect existing types, APIs, lint rules, and tests.
  Consider the smallest automated check before adding prose. Explain its coverage
  and maintenance cost.
- Check changed edge cases, failures, state transitions, and permission boundaries.
  Before approving sensitive changes, verify authentication and access control,
  protect private client, user, firm, credential, and configuration data, and run
  relevant tests.
- Prevent concurrent agents from editing the same file. Use isolated worktrees
  for parallel implementation.
- Before creating a workflow resource, follow
  [Resource Naming](instructions/shared/resource-naming.md) for new resources only.
  Ownership and cleanup require their own evidence and authority.
- The bounded task-resource record below is the only workflow tracking exception.
  Do not add runners, transition databases, sidecars, review fingerprints, event
  ledgers, or automatic delivery actions.

## Executing Saved Plans

These rules apply to native Execute plan, `/goal`, and ordinary requests to
implement a plan. Saved-plan execution does not require invoking `create-plan`.

- Read the plan before editing. Record progress, decisions, material discoveries,
  validation, and outcome in that file. Ask only about unresolved behavior,
  authority, destructive or external actions, or repository ownership.
- Use Goal mode only at the user's request. Keep its runtime progress in Goal mode.
- Before allocating the first disposable resource, follow
  [Task Resources](instructions/shared/task-resources.md) for canonical source
  context. Initialize resource records only for saved-plan execution that needs
  an allocation.
- Follow [Plan Review](instructions/shared/plan-review.md) before controlled or
  explicitly requested independent review, and before a successful plan's optional
  manual review handoff. Controlled review must finish before claiming completion.

## Subagent Models and Names

Keep small tasks in the parent. Before delegating bounded work or required
independent review, follow
[Subagent Roles and Dispatch](docs/subagent-dispatch.md#subagent-roles-and-dispatch).

## Action Boundaries

- Obtain explicit authority before destructive actions, remote data mutation,
  credential use beyond the request, or changes outside the declared
  repositories.
- Do not commit, push, open a pull request, deploy, release, or send external
  messages unless the user explicitly requests that action.
- Never store secrets or credential-bearing output in plans, artifacts, logs,
  commits, or reports.

## Validation and Completion

- Before selecting or running validation, follow
  [Accessibility test approval](instructions/shared/testing.md#accessibility-test-approval).
- Before editing a small fix, state the expected behavior and its check in one
  sentence, then proceed. Record detailed acceptance and validation in the
  living plan when the work requires one.
- Run the smallest sufficient checks for every acceptance criterion and
  completion invariant. For environment-specific evidence, follow the
  [Testing Instructions](instructions/shared/testing.md#environment-requirements).
  Required acceptance evidence cannot be downgraded or skipped.
  Try to recover unavailable required checks. Unavailable required evidence blocks completion.
- Check the actual diff against the request, plan, routed guidance, and unrelated
  work. Report the checks that ran, their results, and the commit or diff they
  exercised. For any unavailable or deferred
  check, report the unverified behavior, risk, blocker, and smallest follow-up.

## `.ai` Repository Boundary

- Track reusable workflow source in the independent `.ai` repository, including
  the shared and platform instruction directories. Use only the nested index
  for staging. Any Git parent must ignore `.ai/`.
- Keep the original application and workflow checkouts read-only during worktree
  execution. New worktree resource records stay under the task root. Existing
  parent-backed records follow the limited source writes in
  [Task Resources](instructions/shared/task-resources.md#existing-parent-backed-plans).
- Keep one ignored `instructions/index.md`. Update it when adding, moving, or
  removing portable guidance. Keep `instructions/local/` and living plans ignored.
  Preserve ignored legacy records unless the user requests cleanup.
- Before `.ai` delivery, follow the [hook and toolchain checks](README.md#checks)
  and [hook verification](instructions/shared/delivery-hygiene.md#hook-verification).
  Install dependencies to enable Husky, resolve failed checks before delivery,
  and run the required hooks when committing or pushing.

Version: 3.9
Last Updated: 2026-12-03
