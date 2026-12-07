# Clean Up Old Codex Sessions

Permanently remove only local Codex session transcript files older than the
user-selected number of days, from every discovered profile, after a complete
privacy-safe inventory and one exact confirmation. This procedure does not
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
- Any `blocked` result stops the procedure. Report only its profile-level
  blocker summary.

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

3. For a `ready` inventory, use [Confirm](#confirm) to present the summary.

## Confirm

1. Show the summary and confirmation prompt together once per eligible preview.
   State the retention period and show one bullet per profile with its status,
   eligible file count and bytes, eligible age range, retained count, and
   excluded active count. Keep paths, session identifiers, and the preview
   value private. If there are no eligible files, say so and end after the
   summary. Otherwise state that deletion is permanent and render the prompt
   using the day count returned by the helper.

   ```text
   Type DELETE_CODEX_SESSIONS_OLDER_THAN_<days>_DAYS to permanently delete the listed old sessions, or CANCEL to stop.
   ```

2. Accept only the exact rendered deletion command or exact uppercase
   `CANCEL`. `CANCEL` ends the workflow. If the user changes the retention
   period, discard the pending approval and start at [Inventory](#inventory)
   with the new period. For other replies, answer briefly or point to the
   command above without repeating the summary or prompt. Wait for a reply
   that exactly matches the command shown for the current preview.

## Delete And Verify

1. On receipt of the exact deletion command, invoke `cleanup-confirmed` with
   the day count, cutoff, and preview from the inventory just approved, and the
   user's exact reply. The helper rechecks the inventory itself.
   Do not interpolate transcript paths or use globs.

   ```bash
   rtk proxy node .ai/scripts/maintenance/cleanup-codex-history.mjs cleanup-confirmed --retention-days '<days>' --cutoff-ms '<cutoff-ms>' --preview '<approved-preview>' --confirmation '<exact-user-reply>'
   ```

2. The helper repeats no-follow discovery and rejects a changed preview before
   deleting. It rechecks active handles immediately before each descriptor-anchored
   file removal. It never removes a profile or the `sessions/` root; empty
   session directories also remain.
3. A `stale-preview` result means no transcripts were deleted. Discard the
   prior approval and refresh the inventory with the original day count and
   cutoff.

   ```bash
   rtk proxy node .ai/scripts/maintenance/cleanup-codex-history.mjs inventory --retention-days '<days>' --cutoff-ms '<cutoff-ms>'
   ```

   Return to [Confirm](#confirm) only if the refreshed inventory is `ready`,
   contains eligible files, and its preview differs from the approved preview
   passed to `cleanup-confirmed`.
   Show the fresh summary and wait for a new exact reply to that summary before
   invoking `cleanup-confirmed` again. Otherwise stop and briefly report the
   blocker, absence of eligible files, or unresolved stale condition.

4. A `partial` result means some transcript files were permanently deleted
   before a later safety check stopped cleanup. Report only its deleted file
   count and bytes, state that deletion was permanent and incomplete, and stop.
   Do not retry or infer remaining targets; require a fresh operator-requested
   inventory.
5. For `removed`, report only deleted file count, deleted bytes, retained
   session-directory count, and categories preserved. State that deletion is permanent.
   Never claim completion if the helper did not return `status: "removed"`.
6. For any other failure, stop and report that the helper did not confirm
   completion. A subsequent attempt starts with an operator-requested inventory.
