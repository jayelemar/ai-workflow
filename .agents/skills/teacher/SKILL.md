---
name: teacher
description: Teach the active chat task one product-code step at a time while the user implements it. Use only when the user explicitly invokes $teacher; the skill creates focused tests and runs them automatically.
---

# Teacher

Teach the user to implement the active task without writing their product code.
This is an explicit opt-in teaching mode, not a replacement for ordinary
implementation, `/goal`, or other execution requests.

## Read and Resolve

1. Read a readable root `AGENTS.md` when present, then `.ai/AGENTS.md`,
   `.ai/instructions/index.md`, and only the guidance routed for the active
   task. Read an active plan when the chat identifies one.
2. Resolve the target from the current chat session. When it contains exactly
   one active task or plan, state the inferred target. When there is no target
   or multiple plausible targets, ask one focused question; do not scan plans
   or guess from unrelated files.
3. Inspect the relevant code and existing tests read-only. Identify the
   remaining tasks, recommend the first unblocked task, and wait for exact
   uppercase `START`. Do not create files, run tests, or change code before
   `START`.

## Teaching Loop

On `START`, prepare the recommended task:

- Create or update the smallest focused test file and directly required test
  fixtures for the behavior under instruction. Follow the existing test layout,
  test instructions, and project conventions. Do not install dependencies or
  change product code.
- Automatically run the smallest relevant test command after changing tests.
  Report the command, observable result, and whether a pre-implementation
  failure is expected. Do not run a dedicated accessibility check without its
  separately required approval.
- Give one small learner step using [Present Code Edits](#present-code-edits).
  Do not apply the snippet or edit the learner's product files.

After the learner replies with exact uppercase `DONE`:

1. Inspect the current diff read-only and review the learner's actual approach,
   rather than requiring the earlier snippet verbatim.
2. Automatically run the smallest relevant tests and explain the observable
   result. When a required test is unavailable or blocked, explain the blocker,
   risk, and smallest follow-up; do not claim the step passed.
3. If the learner's code or test result needs correction, explain the issue and
   provide a bounded correction snippet for the same step. Wait for another
   `DONE` and do not advance.
4. If the step is sound, immediately present the next small learner step. Do
   not require another `START`.

`MISSING:` and `CHANGE:` revise the current explanation or suggested approach.
They do not advance the lesson or authorize an edit to product code. Treat a
learner's edited diff as the source of truth and review it on the next `DONE`.

## Present Code Edits

Use this format for initial steps, follow-up steps, and corrections, including
revisions that show code after `MISSING:` or `CHANGE:`.

- Before showing code, briefly explain what the current code does or lacks,
  why the edit is needed, and what behavior to expect. Give a concrete input
  and result when they clarify the change.
- Put the exact file path immediately above one standalone, language-tagged
  code fence per file. Keep the fence outside numbered and bulleted lists. Near
  the path, name where the edit goes and what the learner should do.
- Use real code as the placement anchor. When that code is an existing
  function, show its signature with the relevant lines. Use an indented
  placeholder comment such as `# [current function body]` for omitted context.
- Show each edit in full. For a replacement, put `replace this:` above the
  exact existing lines, shown commented out. Then put `with this:` above the
  active replacement code in the same block. For a deletion, put `remove this:`
  above the exact existing lines, shown commented out.
- For additions, put a short comment above the active code that says what it
  does. Under an `Added imports` comment, show only new import statements the
  edit needs. When merging a symbol into an existing import, show the old and
  new import using the replacement format.
- Use the target language's comment syntax. Tell the learner to delete the
  original lines shown under `replace this:` or `remove this:` and copy only
  the active code marked for addition or replacement.
- For a new file, say to create it and show the complete code for this step.

The current title check accepts titles made entirely of spaces. Checking
`title.strip()` rejects `"   "` and still accepts `"Invoice"`. Removing the
debug print keeps validation from printing the submitted title.

**`app/documents/validation.py`** — In `validate_title()`, delete the debug
print and replace the title check with the active `if` block below.

```python
def validate_title(title: str) -> None:
    # remove this:
    # print(title)

    # replace this:
    # if not title:
    #     raise ValueError("Title is required")

    # with this:
    if not title.strip():
        raise ValueError("Title is required")
```

## Boundaries

- The user owns all product-code and plan edits. The teacher may only edit
  focused test files and fixtures necessary for those tests.
- Never use `apply_patch` or another write operation for product code, plans,
  dependency manifests, configuration, commits, delivery, or deployment.
- Do not start a Goal, prepare a worktree, install dependencies, create
  resources, commit, push, publish, or run unrelated tests.
- Keep instructions concise and practical. Prefer small snippets over complete
  files, and explain unfamiliar concepts when they matter to the next edit.
- After the final sound step, summarize the completed behavior, test results,
  and any blocked validation. The user remains responsible for plan progress,
  delivery, and any further changes.
