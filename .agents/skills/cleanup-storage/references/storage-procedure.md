# Storage Procedure

Run from the workspace containing the canonical or prepared `.ai` checkout.
Use RTK and Python 3. Keep the helper running in a single interactive command
session with stdin available. Type each structured request on its own line and
wait for the corresponding JSON response. Standard output contains measurements
and safe observations. Keep raw provider output and private report details out
of chat and logs.

```bash
rtk proxy python3 -B .ai/scripts/maintenance/cleanup-storage.py
```

Android and iOS ownership checks also require the workflow's pinned Node
runtime through `fnm` and installed `.ai` dependencies. Prepare a fresh checkout
or prepared worktree using the [workflow install command](../../../../README.md#checks).
If the report shows that the task ownership probe is unavailable, verify
the toolchain and the task resource records, then audit again. Filesystem and
Docker reporting can continue while the native ownership probe is unavailable.

## Audit and choose

1. Send `{"op":"audit"}`. Show used, available, total and percentage used for the
   reported APFS Data container, with GB and GiB labeled. State when a baseline
   is unavailable. Distinguish allocated bytes, estimated recovery and provider
   estimates. The filesystem view uses allocated blocks and can include APFS
   clone storage. Docker estimates overlap the Desktop disk. Report buckets can
   overlap each other and selected candidates. Keep them separate in the
   presentation and omit a combined total.
2. Explain the recommendation, including a short reason when it is empty. Offer
   review of the recommendation, a numbered multi-selection, the full report,
   or cancellation. Show every numbered candidate available for review, its
   cost and any prerequisites. Describe report-only blockers without exposing
   personal filenames, provider descriptions or credentials. Offer the Docker
   Desktop Builders route for cache review. Show the count of unverified
   builders alongside verified estimates.
3. Send the chosen numbers with `{"op":"select","numbers":[1,3]}`. Selection
   sets the preview order. It grants no authority. Show the upcoming stages in
   the returned order. Use the scope field to distinguish workspace-relative
   filesystem entries from paths relative to the current user's home. Ask which
   shared downloads or devices the operator still needs before selecting their
   removal. Preserve a required AVD or simulator when the operator needs it.

## Preview, decide and verify

1. Send `{"op":"next"}`. Present the exact relative path or provider selector,
   action, measured size, estimate, rebuild or download cost, affected data and
   dependencies. The preview explains when a size is unavailable. Explain that
   the operator can reply `CONFIRM CLEANUP`, `SKIP`, or `CANCEL`.
2. Relay only the exact decision for the displayed stage. For example, after
   the operator types the confirmation verbatim for stage 1, send
   `{"op":"decide","stage":1,"answer":"CONFIRM CLEANUP"}`. A generic approval,
   initial request to free space, previous stage confirmation or selection
   never authorizes this stage. Stop the session on cancellation.
3. Present the verified result and observed change in APFS free space from the
   sample taken at the apply boundary. A final safety check follows the sample.
   APFS
   activity, snapshots and clones can change the delta independently of the
   stage. When the result sets `refreshRequired`, send another audit to refresh
   recommendations, then request the next selected preview. For a
   partial, blocked or unexpected result, pause and show the result. Request a
   new audit, selection, preview and decision before any retry. Preserve data
   if restoration is blocked and report the isolated recovery location.
4. Send `{"op":"report"}` for the current invocation's completed results. Show
   each completed, absent, skipped, failed or blocked stage, the observed
   deltas, and remaining choices. End stdin. The helper stores the queue and
   decisions in memory for this invocation.

## Ownership and recovery

| Scope                                     | Evidence and eligibility                                                                                                                                            | Recovery or route                                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Generated output and disposable downloads | Exact known path, generation evidence, idle scope, safe ancestors and target identity. Git-tracked paths and directories containing protected metadata are refused. | Rebuild, reinstall from the tracked lockfile or re-download. Local edits in a dependency tree are lost.    |
| Android AVDs and iOS devices              | Native registration, exact name and location or device-set and UDID, inactive state, and no task reservation.                                                       | Guest state and snapshots are lost. Use `$cleanup-worktree` for plan-owned resources.                      |
| Android images                            | Exact package in a private SDK scope. The helper requires zero registered dependencies at apply.                                                                    | Reinstall the package or review shared SDKs in Android Studio.                                             |
| iOS runtimes                              | Report only. The dry run verifies the UUID selector. CoreSimulator uses a global runtime inventory across device sets.                                              | Review in Xcode Settings under Components.                                                                 |
| Docker                                    | Local Unix endpoint, daemon identity and scoped builder observation for estimates.                                                                                  | Report only. Review the Docker Desktop Builders panel.                                                     |
| Git, personal data and Codex state        | Report-only groups.                                                                                                                                                 | Use `$cleanup-sessions` for transcript retention and `$cleanup-worktree` for plan resources and worktrees. |

When a scope is inaccessible, active, shared, ambiguous or owned by a task,
use its report-only result. Keep existing outside-root provider configuration
and custom cache roots intact unless the helper verifies their scope. For a
provider with no bounded adapter, show its UI route where available. Do not run
manual removal commands as a fallback. The helper cannot undo a successful
deletion. Close consumers in the normal tool UI before auditing their scope
again.
