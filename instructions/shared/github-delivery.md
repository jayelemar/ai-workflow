# GitHub Delivery Instructions

## Purpose

Use the intended local GitHub account for repository checks and publication,
independently of the account connected to ChatGPT.

## Rules

- Use the local GitHub CLI (`gh`) for remote repository checks and pull-request
  actions. Use each repository's configured Git remote for pushes. Use the
  ChatGPT GitHub connector only when the user explicitly requests that connector.
- Resolve each repository's destination independently, including nested workflow
  repositories. Account fallback must not change the repository, remote, or
  branches. Publishing still requires the authority defined by
  [AGENTS.md](../../AGENTS.md#action-boundaries) and the invoked delivery skill.
- Default account priority is `jayelemar`, then `jay-mobii`. An explicitly
  requested account takes precedence over this default. Check available local
  CLI accounts before asking the user to connect or reconnect an account.
- Verify the selected account's identity and destination access before remote
  mutations. If the active CLI account differs from the selected account, use
  command-scoped credentials from the CLI's saved accounts and verify the
  effective identity. Do not run `gh auth switch` or change shared global
  authentication configuration underneath another project.
- If `jayelemar` authentication or destination access fails, try `jay-mobii` with
  command-scoped credentials and verify its identity and access before retrying.
  If neither account has the required access, report that blocker. Do not use an
  unrelated connector account as an automatic fallback or ask to reconnect
  ChatGPT when the requested local CLI account already has sufficient access.
- Do not switch accounts for test failures, network outages, branch conflicts,
  or other unrelated errors. If a write has an uncertain outcome, inspect remote
  state before retrying to avoid duplicate commits, pushes, or pull requests.
- Keep tokens in memory and pass them only through the individual command's
  environment when needed. Never print them or save them in files, command
  arguments, logs, plans, or reports.
- Verify Git push authentication separately from CLI authentication, including
  the configured SSH identity for SSH remotes. A successful CLI identity check
  does not prove which account Git uses. Do not rewrite the remote to work around
  a credential mismatch.
- Keep commit author name and email separate from authentication. Follow the
  repository's identity and email privacy preferences without changing history.

## Validation

- Confirm the effective CLI identity and destination permissions. For the active
  account, `rtk proxy gh api user --jq .login` identifies the account; run the
  same check with any command-scoped credentials selected for publication.
- Inspect the exact destination, replacing `OWNER/REPO` with the resolved
  repository:

  ```bash
  rtk proxy gh repo view OWNER/REPO --json nameWithOwner,viewerPermission
  ```

  Check permissions for the intended operation, not merely whether a public
  repository can be read.

- Confirm the push destination and authenticated Git identity, then follow the
  invoked skill's checks for existing PRs, publication, and result verification.
