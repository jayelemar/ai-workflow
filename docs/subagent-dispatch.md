# Subagent Roles and Dispatch

Use subagents for bounded research or implementation when delegation materially
helps, and for required independent review. Keep small tasks in the parent.
Use these defaults unless the user explicitly requests another runtime.

| Role       | Model         | Reasoning effort | Assignment                         |
| ---------- | ------------- | ---------------- | ---------------------------------- |
| `scout`    | `gpt-6-luna`  | `medium`         | Read-only exploration and research |
| `builder`  | `gpt-6-luna`  | `high`           | Implementation and focused fixes   |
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

## Verify Dispatch

Compare accepted spawn arguments with the role/name/model/effort and record
only exposed runtime metadata. Requested settings alone do not independently
prove the execution model or support in another client.
