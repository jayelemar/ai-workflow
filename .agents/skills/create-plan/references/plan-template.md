# Living Plan Reference

Use one plan only when planning materially improves complex, ambiguous,
cross-cutting, controlled, or long-running work. Omit sections that do not help
the task.

## Template

```md
# <Outcome>

Mode: standard | controlled

## Goal

<Observable result and definition of done.>

## Execution Environment

- Venue: current checkout | worktree
- Relevant dependencies: <only the stores, services, runtime processes, and native/browser/device targets the requested behavior uses>
- Evidence and constraints: <effective configuration inspected, availability, safe-use limits, or focused follow-up needed>

## Boundaries and Non-Goals

- In scope: <repositories, components, and behavior>
- Preserve: <compatibility, security, data, and unrelated work>
- Out of scope: <explicit exclusions>

## Decisions

- <Material decision and concise rationale>

## Tasks and Progress

- [ ] <Outcome-oriented task with ownership and validation>

## Validation

- Required: `<exact command or bounded check>` — <observable result>
- Optional: `<check>` — <value and deferral rule>

## Discoveries

- None.

## Outcome

Pending.
```

## Planning rules

- When the user does not supply the plan path, save it under `.ai/plans/`. The
  generated filename stem must contain 2–4 meaningful words joined by single
  hyphens, excluding the `.md` suffix (for example, `admin-login-fix.md`).
  Prefer the shortest specific name, omit dates and filler words, and resolve a
  collision with a different 2–4-word name instead of overwriting a plan.
- Derive desired behavior from the user; use the codebase only for current
  facts and constraints.
- Record the execution venue in every saved plan. If the venue is not explicit,
  ask whether to use the current checkout or a worktree. Do not ask a generic
  resource-type question.
- For current-checkout execution, inspect and record only the dependencies the
  affected behavior uses, at their consuming configuration boundaries. Never
  print secrets, start services, allocate devices, modify shared data, adopt
  existing resources, or initialize task resources while planning.
- Use the same execution-environment structure for every project type. Ask a
  focused follow-up only when a required dependency, safe venue, or effective
  configuration remains ambiguous or unavailable.
- Map every required outcome to implementation ownership and sufficient
  validation.
- Add environment, migration, rollback, security, or cross-repository detail
  only when the changed boundary requires it.
- Keep tasks independently understandable and ordered by dependency.
- When saving is permitted, report the exact path and offer this ready-to-copy
  execution prompt without starting it. Native Execute plan and ordinary
  implementation requests follow the same repository execution rules:

  ```text
  /goal Implement <exact-plan-path>. Preserve its boundaries, keep the plan updated, run every required validation, and finish only when its definition of done is proven.
  ```

- For a controlled plan, also require completion of the plan's independent
  final review before finishing.
