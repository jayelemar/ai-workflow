---
name: pull-request
description: Prepare a GitHub pull request from the complete branch diff. Use when the user asks to draft, prepare, or create a PR; publish when explicitly authorized or after approval of the exact preview.
---

# Pull Request

Prepare and create one GitHub pull request from the task's current sub-branch
into its parent branch after explicit publication authorization.

Read before acting:

- `.ai/AGENTS.md`
- `.ai/instructions/index.md`
- repository-local `AGENTS.md` files
- `.ai/instructions/shared/delivery-hygiene.md`
- `.ai/instructions/shared/github-delivery.md`
- repository-local pull request or branch instructions when present

## Inputs

- Repository (optional): a local repository path or an established task repository name.
- Parent branch (optional, also called base): the branch that should receive the
  sub-branch's changes.

## Resolve Destination

Before drafting or mutating anything:

1. Use the explicitly named repository; otherwise use the single repository
   clearly established by the task's work. If multiple repositories are involved
   or ownership is unclear, ask which one. Neither the skill's storage location
   nor the shell's working directory selects the repository. In particular,
   `.ai` and its containing project are separate repositories.
2. Verify the selected Git top level and current branch, then read its local
   instructions. Scope all Git operations to that checkout explicitly.
3. Use the parent branch explicitly named by the user, including earlier in the
   task; otherwise use the branch clearly recorded in task context when the
   sub-branch was created. If unknown, ask the user to name it before drafting.
   Do not guess from Git history, branch names, or a tracking branch. `AUTO` is
   not supported; never substitute the repository's default branch.
4. Resolve the destination GitHub repository and, if needed, the push remote
   and branch from explicit instructions or unambiguous Git configuration.
   The repository receiving the PR may differ from the fork receiving the push.
   Ask when multiple remotes or forks leave either destination unclear; do not
   assume `origin` identifies the intended destination.
5. Verify the parent branch exists in the destination repository. If unavailable,
   report the problem and ask for a correction; do not create or substitute it.

Before remote checks or PR actions, read and follow
[GitHub Delivery](../../../instructions/shared/github-delivery.md). Use the local
GitHub CLI and verify the selected account's identity and destination access as
that guide requires.

Resolving missing information does not approve publication. Confirm the resolved
project and branch direction once, with the complete preview below when one is
required.

## Inspect First

In the resolved repository:

1. Stop if the current branch is detached or matches the parent branch.
2. Inspect working-tree status, commits unique to the branch, and the complete
   diff from the merge base through `HEAD`.
   Use the resolved parent branch for the merge base.
3. Inspect available validation evidence and applicable repository
   instructions.
4. Check the resolved GitHub repository for an open pull request from this head,
   including its owner for a fork. If one exists, report its URL and stop without
   creating a duplicate, even if its base differs from the intended parent.

Do not include uncommitted changes in the proposed pull request. Disclose any
remaining staged, unstaged, or untracked files and whether they appear related
to the branch changes.

## Title

Before drafting, follow
[Commit Subjects and PR Titles](../../../instructions/shared/delivery-hygiene.md#commit-subjects-and-pr-titles).

- For one commit, reuse its subject when it accurately represents the complete
  diff.
- For multiple commits, synthesize one title for their combined outcome.
- Never use a commit SHA, commit count, ticket-only title, or vague wording.

## Description

Keep the description short, specific, and easy to scan. State concrete outcomes
under Summary:

```markdown
## Summary

- <outcome-focused summary>
```

- For a simple change, prefer one short Summary bullet. Add bullets only for
  distinct outcomes; do not impose a fixed count or pad the description.
- Summarize the complete diff's user-visible or operational outcomes, not the
  commit list.
- Omit the Validation section and routine check results from both the PR
  description and chat preview. Continue inspecting validation evidence as
  required above; the compact output does not waive checks.
- Follow [Delivery Hygiene](../../../instructions/shared/delivery-hygiene.md)
  for missing required evidence, risk, compatibility, migration, recovery, and
  deferred-check reporting. Surface material exceptions in a brief Notes
  paragraph inside the description when needed.
- Omit background, implementation detail, and repeated explanations unless they
  help reviewers assess the change. Do not add commit SHAs, a commit-by-commit
  narrative, or an automatic checklist. Brevity must not hide failed or deferred
  checks or material risks.

Simple change example: “Correct the saved-settings label.”

Sensitive change example: “Require transcript session ownership.” Notes: required
staging expiry check is blocked by unavailable staging; acceptance remains
outstanding. Revert if valid owners are rejected, retaining server access controls.

## Publication Authorization

An explicit user request in the current task to push the branch and create the
pull request authorizes publication once the repository, head, base, and
complete diff have been verified. Do not ask for a second approval solely to
repeat an exact preview.

When the user asks only to draft or prepare a PR, has not requested a push or
PR creation, or has not supplied a resolvable base, use the preview below and
wait for approval. Missing account access, an ambiguous destination, an
existing PR, or a changed branch state still stops publication for resolution.

## Proposal Before Mutation

Use this compact preview with the exact proposed title and description:

````text
**Branches:** `<sub-branch>` → `<parent-branch>`

**Proposed PR** · `<owner/repository>`
**Push:** Upload this branch’s changes to GitHub (`<remote>`).

**Title:** `<type(scope): title>`

**Description:**

```
## Summary

- <short, specific outcome>
```

**Create this PR?**
````

- Show the destination GitHub repository and head → base direction once. Include
  the head's owner when it comes from a fork. Verify the local repository as
  required above, but omit its path and link from the output.
- Use the displayed Push shorthand only when the push destination matches the
  displayed repository and head branch. Otherwise show the exact remote,
  repository, and branch. If a push is unnecessary, show **Push:** Not needed.
- Keep Summary and any necessary Notes inside the exact description code block.
  Omit routine validation output. Put required uncommitted-file disclosures or
  other publication exceptions outside the description in a concise separate
  note before the question; do not repeat notes.
- Keep any required approval-rule explanation short and separate after the
  question.

Show this preview and wait for explicit approval unless the current task already
contains explicit authorization to push and create this exact PR. Do not require
a separate branch-only approval before this preview.

## Create

After publication authorization:

1. Recheck the local repository root, GitHub destination, push destination,
   current sub-branch, parent branch, `HEAD`, working-tree status, and existing
   pull requests. If the resolved repository, destination, branch, or commit
   changed materially, stop and obtain approval of a revised full preview.
   If a pull request now exists, report its URL and stop without a duplicate.
2. Push the current sub-branch normally to the approved remote and branch when
   needed, using `git push` with the remote and branch specified explicitly.
   Never push the parent branch as part of this workflow.
3. Create the pull request with the approved repository, base, head (qualified
   by owner for a fork), title, and description through the local GitHub CLI.
   Pass the repository and branches explicitly rather than relying on
   working-directory or tool defaults. Use a body file to preserve the exact
   multiline description. An explicitly requested connector follows the account
   verification rules in the GitHub delivery guide.
4. Re-read the created pull request to confirm its repository, branch direction,
   title, description, and URL.

Never commit, amend, rebase, squash, force-push, merge, close, or modify another
pull request as part of this workflow.

## Final Report

Report:

- pull request URL;
- destination GitHub repository, title, and sub-branch → parent-branch;
- push result;
- remaining staged, unstaged, or untracked files; and
- any failure or metadata difference found during verification.
