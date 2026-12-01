# Prune Old Codex Sessions

Permanently remove only local Codex session transcript files older than seven
days, from every discovered profile, after a complete privacy-safe inventory
and two exact confirmations. This procedure does not remove indexes, databases,
configuration, credentials, caches, logs, plugins, skills, recent transcripts,
or any remote data.

## Preconditions

- Run from the workspace that contains the canonical `.ai/` source and use
  only `rtk proxy node .ai/scripts/maintenance/cleanup-codex-history.mjs`.
  Do not recreate its filesystem behavior with shell commands.
- The helper operates only on the current operating-system user's home. It
  accepts no profile or home-directory override.
- Python 3 must be available locally for descriptor-anchored deletion. If it
  is unavailable, the helper must stop without deleting a transcript.
- Treat every helper result and filesystem error as private diagnostic data.
  Never print transcript paths, thread/session identifiers, content, profile
  configuration, environment values, process details, or `lsof` output.
- The helper must report `status: "ready"`; any `blocked` result stops the
  procedure without deletion. Report only its profile-level blocker summary.

## Inventory

1. Run the helper's `inventory` command with no mutation arguments. It discovers
   only real immediate `.codex` and `.codex-*` directories, refuses symlinks or
   unsafe session trees, captures one seven-day cutoff, and excludes any open
   transcript proven by local process evidence.

   ```bash
   rtk proxy node .ai/scripts/maintenance/cleanup-codex-history.mjs inventory
   ```

2. Show one bullet per discovered profile with its status, eligible file count
   and bytes, eligible age range, retained count, and excluded active count.
   Also show every blocker. Do not include paths or identifiers.
3. If no eligible files exist, report that no session transcript is eligible
   and stop without requesting confirmation.
4. After a complete ready inventory with eligible files, ask exactly:

   ```text
   Type CLEAN_CODEX_SESSIONS_OLDER_THAN_7_DAYS to prepare permanent deletion of every listed old session, or CANCEL to stop.
   ```

5. Accept only exact uppercase `CLEAN_CODEX_SESSIONS_OLDER_THAN_7_DAYS` or
   exact uppercase `CANCEL`. `CANCEL` stops unchanged. Any other response makes
   no changes and repeats that exact prompt. Scope selection alone authorizes
   no deletion.

## Confirm

1. Re-run `inventory` with the original `--cutoff-ms` value. It must remain
   `ready` and return the exact same preview value. If it differs or blocks,
   show the new summary and restart at [Inventory](#inventory); do not carry a
   previous scope selection forward.

   ```bash
   rtk proxy node .ai/scripts/maintenance/cleanup-codex-history.mjs inventory --cutoff-ms '<original-cutoff-ms>'
   ```

2. Show the refreshed aggregate profile summary and state that eligible
   transcript deletion is permanent, while databases and indexes remain.
3. Ask exactly:

   ```text
   Type PROCEED_CLEAN_CODEX_SESSIONS to permanently delete only the listed old sessions, or CANCEL to stop.
   ```

4. Accept only exact uppercase `PROCEED_CLEAN_CODEX_SESSIONS` or exact uppercase
   `CANCEL`. `CANCEL` stops unchanged. Any other response makes no changes and
   repeats that exact prompt with both options.

## Delete And Verify

1. Invoke `cleanup-confirmed` with the original cutoff, refreshed preview,
   exact scope command, and exact final confirmation. Do not interpolate
   transcript paths or use globs.

   ```bash
   rtk proxy node .ai/scripts/maintenance/cleanup-codex-history.mjs cleanup-confirmed --cutoff-ms '<original-cutoff-ms>' --preview '<refreshed-preview>' --scope CLEAN_CODEX_SESSIONS_OLDER_THAN_7_DAYS --confirmation PROCEED_CLEAN_CODEX_SESSIONS
   ```

2. The helper repeats no-follow discovery and rejects a changed preview before
   deleting. It rechecks active handles immediately before each descriptor-anchored
   file removal. It never removes a profile or the `sessions/` root; empty
   session directories also remain.
3. A `stale-preview` or `blocked` result means no successful cleanup. Report
   its safe aggregate summary and restart from [Inventory](#inventory) only if
   the operator asks again. Do not retry deletion automatically.
4. A `partial` result means some transcript files were permanently deleted
   before a later safety check stopped cleanup. Report only its deleted file
   count and bytes, state that deletion was permanent and incomplete, and stop.
   Do not retry or infer remaining targets; require a fresh operator-requested
   inventory.
5. For `removed`, report only deleted file count, deleted bytes, retained
   session-directory count, and categories preserved. State that deletion is permanent.
   Never claim completion if the helper did not return `status: "removed"`.
