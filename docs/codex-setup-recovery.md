# Codex Setup Recovery

Read this guide when setup reports a conflict or a partial write, or when
setup or dependency installation fails. Follow the [setup preflight and preservation rules](codex-setup.md#conflicts-and-recovery)
when resolving the reported condition.

## Setup Conflicts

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

## Sandbox Permission and Network Failures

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
   rerun the command in [Run Setup](codex-setup.md#run-setup). If package requests also fail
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
   [Verify Setup](codex-setup.md#verify-setup) in a fresh client to establish native discovery
   and instruction routing.
