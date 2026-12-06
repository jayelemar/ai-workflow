# Clean Up Old Codex Sessions

Permanently remove only local Codex session transcript files older than the
user-selected number of days, from every discovered profile, after a complete
privacy-safe inventory and two exact confirmations. This procedure does not
remove indexes, databases, configuration, credentials, caches, logs, plugins,
skills, recent transcripts, or any remote data.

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

1. If the user has not already supplied a positive whole number of days for
   this cleanup, ask the question below. Wait for a valid answer before
   running the helper. There is no default. `CANCEL` stops the workflow.

   > How many days of Codex sessions should I keep? Enter a positive whole
   > number, or type CANCEL to stop.

2. Run the helper's `inventory` command with the selected number of days. It
   discovers only real immediate `.codex` and `.codex-*` directories, refuses
   symlinks or unsafe session trees, captures one cutoff, and excludes any open
   transcript proven by local process evidence.

   ```bash
   rtk proxy node .ai/scripts/maintenance/cleanup-codex-history.mjs inventory --retention-days '<days>'
   ```

3. State the selected number of days. Show one bullet per discovered profile
   with its status, eligible file count and bytes, eligible age range, retained
   count, and excluded active count. Also show every blocker. Do not include
   paths or identifiers.
4. If no eligible files exist, report that no session transcript is eligible
   and stop without requesting confirmation.
5. After a complete ready inventory with eligible files, ask exactly as shown,
   replacing `<days>` with the day count returned by the helper:

   ```text
   Type CLEAN_CODEX_SESSIONS_OLDER_THAN_<days>_DAYS to prepare permanent deletion of every listed old session, or CANCEL to stop.
   ```

6. Accept only the exact rendered scope command or exact uppercase `CANCEL`.
   `CANCEL` stops unchanged. Any other response makes no changes and repeats
   that exact prompt. Scope selection alone authorizes no deletion.

## Confirm

1. Re-run `inventory` with the original `--retention-days` and `--cutoff-ms`
   values. It must remain `ready` and return the exact same preview value.
   If it blocks, show the blocker summary and stop. If the preview differs,
   show the new summary and restart at [Inventory](#inventory). If the user
   changes the day count at any point, start a fresh inventory with that count.
   In either restart, obtain both confirmations again.

   ```bash
   rtk proxy node .ai/scripts/maintenance/cleanup-codex-history.mjs inventory --retention-days '<days>' --cutoff-ms '<original-cutoff-ms>'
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

1. Invoke `cleanup-confirmed` with the original day count and cutoff,
   refreshed preview, exact scope command, and exact final confirmation.
   Do not interpolate transcript paths or use globs.

   ```bash
   rtk proxy node .ai/scripts/maintenance/cleanup-codex-history.mjs cleanup-confirmed --retention-days '<days>' --cutoff-ms '<original-cutoff-ms>' --preview '<refreshed-preview>' --scope 'CLEAN_CODEX_SESSIONS_OLDER_THAN_<days>_DAYS' --confirmation PROCEED_CLEAN_CODEX_SESSIONS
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
