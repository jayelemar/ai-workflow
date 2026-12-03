# Task Resource Instructions

## Purpose and scope

Track new disposable local resources for saved-plan execution in the main
checkout or native worktrees. Use the original workspace's
`.ai/scripts/resources/task-resources.mjs` helper. One authoritative manifest at
`.ai/artifacts/<plan-name>/resources.json` covers all of a plan's executions.
The path is relative to the prepared task root for worktree-local plans and
the original workspace for parent-backed plans. Resource ownership requires
native provider evidence in addition to the manifest.
Version 1 supports local Docker, iOS Simulator, and Android Emulator. Report
unsupported providers and stop before allocating through them.
Compose services delegated through `services.*.provider` are also unsupported,
even when a provider plugin is installed; reject them before any allocation.

## Worktree startup

Start the session at the prepared task root, whether it is a native Git worktree
or a coordination directory with child worktrees. With the local CLI's built-in
permissions, start the ordinary session with:

```bash
rtk proxy codex --no-daemon -C '<task-root>' -c 'default_permissions=":workspace"' --ask-for-approval on-request
```

Use the client's approved policy for custom or managed sessions. Preserve the
client's configured approval reviewer. For existing parent-backed tasks that need
tracked resources, use their [scoped startup](#existing-parent-backed-plans).
Verify the effective workspace permissions and approval policy in the session
that will execute the task. In the interactive CLI, check `/status` for the
working directory and `/permissions` for the active permissions. Confirm that
the prepared checkouts are writable and the original workspace is read-only,
subject to the existing parent-backed exceptions. The nested workflow config at
`.ai/.codex/config.toml` is part of the workflow checkout. The client's active
policy determines access from the task root.

When the original helper initializes the first resource, it verifies the source
identity and Git registrations and writes the new worktree-local manifest, lock,
and plan marker inside the task root.

### Check Docker and loopback access

From that same Codex session, run only the checks the plan requires. Finish them
before initializing resource tracking or starting the affected tests. These
checks also apply to browser-only tasks that need no tracked resources.

- For local Docker, confirm that `docker` is available. Resolve the endpoint as
  the resource helper does. A nonempty `DOCKER_HOST` takes precedence. Otherwise,
  use `rtk docker context inspect --format '{{.Endpoints.docker.Host}}'` for
  Docker's selected context, including a `DOCKER_CONTEXT` override. Require a
  local Unix socket URI beginning `unix:///` and keep credentials out of logs.
  Probe that exact socket with
  `rtk docker --host '<local-socket-uri>' version --format '{{.Server.Version}}'`
  and keep the same Docker settings for provisioning. A server version and exit
  status zero confirm connectivity. An absent CLI requires an installed Docker
  client. A stopped or nonlocal daemon requires a running local engine and a
  local context or socket.
- For local browser testing that needs a loopback bind, use the prepared Node
  runtime after [toolchain readiness](../../.agents/skills/worktree-setup/references/toolchain-setup.md).
  This command binds an ephemeral port, connects to it, then closes the listener:

  ```bash
  rtk proxy node --input-type=module <<'NODE'
  import { createServer, connect } from "node:net";

  const server = createServer((socket) => socket.end());
  server.listen(0, "127.0.0.1");
  server.once("listening", () => {
    const client = connect(server.address().port, "127.0.0.1");
    client.setTimeout(3000, () => client.destroy(new Error("Loopback connection timed out")));
    client.once("end", () => server.close());
  });
  NODE
  ```

  A successful exit confirms bind and connect. A denied bind needs approval to
  listen on `127.0.0.1`. A denied connection needs loopback connection access.

If a probe is denied by the sandbox, request approval for that specific command
and retry it from the same session. Record whether it succeeded under the
baseline or with approval. An approved command can run outside the sandbox, and
later commands still follow the client's approval policy. Scope requests to the
exact command and task directory. Before approving a Docker allocation, inspect
its resolved host mounts, including Compose named volumes that bind a host path
through `driver_opts` (`device` with a bind option). Resolve symlinks in host
paths before checking containment. Keep writable host mounts inside the prepared
task. For any mount outside the task, verify that the canonical host source
already exists and require read-only access. Use Compose long syntax with
`bind.create_host_path: false` for a direct bind mount and
`volume.nocopy: true` on every attachment of a bind-backed named volume. Verify
the equivalent protections when another supported Docker interface configures
the mount. Stop before requesting approval if the source path or the required
settings cannot be verified. Apply the usual command approval policy for device
access too.

If a required check still fails, stop before `init` or the affected test. Name
the blocked permission, such as the selected Docker Unix socket, loopback bind,
or command escalation. If the client or managed policy disallows the needed
approval, ask the administrator for that specific access or resume with a client
and policy already approved for it. Use the saved plan and the same task root
for recovery.

### Existing parent-backed plans

The existing source manifest or marker keeps the plan on its original storage
path. Use the scoped startup below when that plan's worktree needs a tracked
device or service. It grants writes to the source artifact directory, lock,
source plan, and marker staging file. Shared workflow files, application source,
unrelated task files, and source Git metadata stay read-only.

- For the local Codex CLI using the built-in workspace permissions, run the
  original helper's scoped launcher in the operator terminal.

  ```bash
  rtk proxy fnm exec --using=22.23.1 -- node '<source-workspace>/.ai/scripts/resources/task-resources.mjs' launch-codex --workspace '<source-workspace>' --plan '.ai/plans/<plan-name>.md' --root '<task-root>'
  ```

  The launcher uses a session-only permission profile and runs a sandbox check
  before opening a new Codex session. It can prepare the ignored runtime
  directories on first use. No resource record or execution context exists
  until `init` succeeds. The launcher uses the existing workspace network and
  approval defaults.

- For a custom or managed client, the client must apply an approved scoped
  policy. The task-specific grants cover `.ai/artifacts/<plan-name>/`,
  `.ai/tmp/task-resources.lock`, `.ai/plans/<plan-name>.md`, and its atomic
  staging file `.ai/plans/.task-resources-<plan-name>.tmp` in the original
  workspace. The runtime parents `.ai/artifacts/` and `.ai/tmp/` must exist.
  A repository handoff alone does not grant access.
- Run the same command with `check-writes` in place of `launch-codex` at
  execution startup. It uses the lock, checks writable existing files, and
  exercises a temporary rename inside the artifact directory. The probes
  create no ownership record or plan marker. Custom policies must also permit
  renaming over the exact source plan and manifest paths. The first `init`
  performs those replacements before provisioning. Leave this check out of
  tasks that need no tracked resources.
- A denied write names the blocked path. If the client cannot apply the grant
  to the current session, start a fresh scoped session from the saved
  task-local plan in the existing worktree. Confirm the same source workspace,
  plan, and execution root. The saved plan is sufficient for this handoff. An
  unverified or unsupported client must stop before allocation.

## Rules

- Before provisioning, read and follow [Resource Naming](resource-naming.md).
  It owns descriptive names for new allocations; existing resources retain
  their names and all ownership and cleanup safeguards below.
- Resolve and retain the canonical original workspace, source-relative plan
  `.ai/plans/<plan-name>.md`, exact execution root, and repository mapping before
  provisioning. Worktree handoffs must carry the original workspace and source
  plan explicitly. Never infer source context from the nearest copied `.ai/`.
- Immediately before the first resource allocation, invoke the original helper:

  ```bash
  rtk proxy node '<source-workspace>/.ai/scripts/resources/task-resources.mjs' init --workspace '<source-workspace>' --plan '.ai/plans/<plan-name>.md' --root '<execution-root>'
  ```

  Add `--project-name '<source-project-label>'` when canonical source-local
  guidance configures a descriptive label (JavaScript input `projectName`). Init
  persists the resolved optional `projectName` in the existing v1 manifest;
  without a supplied or recorded label it uses the canonical source workspace
  basename. Legacy records without that field remain valid and use the same
  fallback without a read-time rewrite. A later init may set a previously absent
  label for future allocations. Preserve a recorded label on resume; a conflicting
  explicit label is rejected. `TASK_RESOURCES_CONTEXT` and ownership identity
  formats remain unchanged. Do not parse arbitrary instruction prose as executable
  configuration or create a second configuration file.

  Main-checkout execution uses its original workspace or an exact primary
  repository as the execution root; worktree execution uses its prepared task
  root. Init creates a separate
  execution UUID. Use `--resume '<execution-UUID>'` only for an explicitly resumed
  execution after ownership and availability checks. Do not initialize during
  planning, worktree-only setup, or tasks requiring no resources.
  A running Android emulator with unverified guest availability leaves its
  execution inactive when resume is attempted.

- Capture init's JSON and supply that exact JSON as `TASK_RESOURCES_CONTEXT` in
  every resource-creating child's environment, including test runners, smoke
  scripts, and commands launched from another checkout. Use structured process
  arguments and an environment object; never `eval`, source, or interpolate JSON
  as shell code. Keep this context throughout execution. Invalid supplied context
  fails closed; do not unset it to bypass a failure. Context identifies ownership;
  it does not instrument tools that create resources internally.
- Run the original helper from task-local execution. It selects the record from
  the original workspace, source plan, and verified task root. The worktree-local
  manifest, private Android data, lock, and marker stay in the task root. The
  parent-backed path keeps its existing source artifact, lock, and marker. Use
  `$cleanup-worktree` for worktrees that own resources so their records remain
  available through provider teardown. Manual removal can erase the ownership
  evidence needed to recover external resources. Do not copy or hand-edit records,
  or infer ownership from a provider name. If a known record is missing or two
  stores claim the same plan, preserve the evidence and stop before allocation
  or deletion.
- Provision through the original `.ai` helper. It requires its own installed
  dependencies and the chosen local provider CLI, independently of any application
  package, framework, test SDK, directory name, or environment-variable convention.
  For Docker containers, send configuration JSON through stdin to `docker-create`:

  ```json
  { "image": "postgres:18-alpine", "ports": [5432] }
  ```

  The command is `node '<source-workspace>/.ai/scripts/resources/task-resources.mjs' docker-create`
  with the context supplied in its environment. The result contains the container
  ID, generated name, and actual loopback host ports. Configuration may also contain `command`,
  `environment`, `networkId`, and owned `volumeMounts`; see the helper API in
  `scripts/resources/fixtures.mjs`. Environment and command values pass directly
  to Docker and are never written to the artifact or printed in helper output.
  The Docker provider invokes the native CLI directly through structured process
  arguments, bypassing command-history proxies such as `rtk proxy`. Pass sensitive
  configuration to the helper through stdin; do not put it in tracked shell arguments.
  Tagless source images resolve to exact `:latest` references before local cache
  lookup or pulling; explicit tags, digests and immutable IDs retain their meaning.
  Mount targets containing commas are unsupported: Docker parses `--mount` as
  CSV, so the helper rejects those targets before allocating volumes or containers.
  Use `docker-network` for a new private execution network. The JavaScript exports
  provide the same operations and verified normal teardown for `.ai`-owned scripts.

- For tracked local development Compose, choose the execution's configuration:

  ```bash
  rtk proxy node '<source-workspace>/.ai/scripts/resources/task-resources.mjs' compose-up --directory '<execution-project-directory>' --file '<configuration.yaml>'
  ```

  Repeat `--file` for ordered configuration fragments. Without `--file`, the helper
  accepts exactly one default Compose filename in that directory; ambiguous
  defaults require an explicit choice. Files must stay inside the execution root
  through real directories and regular files. Both the CLI and direct JavaScript
  API enforce these checks using the recorded execution root. Each execution receives its own
  containers, volumes, network, image tags, and loopback ports. Caller-provided
  application configuration remains unchanged: supply connection settings through
  the application's existing supported configuration. The checked resolved
  configuration stays in memory and passes through stdin for build/start; later
  source-file changes cannot introduce unrecorded allocations. Inherited mounts
  and service multiplicity other than one are unsupported. Unsupported Compose resource
  shapes fail before container provisioning. Image-declared data paths require
  explicit mounts; otherwise Compose would silently allocate unrecorded storage.
  Built images are recorded and checked before containers start. A failed
  preflight retains any build evidence for normal recovery. Do not borrow
  another task's resources, adopt
  an existing ID, or treat a display name as ownership evidence.

- Tools that create their own resources are tracked only when they use this
  helper or support ownership metadata before creation and external resource
  configuration. Merely passing context to an unmodified test runner cannot
  automatically record its internal containers. Report an unsupported creation
  path instead of adopting leftovers or editing application source to install
  this workflow. Existing unrecorded resources require separate explicit cleanup.

- Before creating or using devices, follow
  [Mobile Virtual Devices](../mobile/virtual-devices.md). New iOS devices receive
  ownership proof inside their data directory. The Android helper reserves an
  AVD name and records its ownership before calling the installed Android SDK
  tools. It keeps that AVD's data in a private directory under the canonical
  task artifact. Never plant ownership metadata on an existing device.
- Android setup uses macOS or Linux and requires Android SDK Command-Line Tools,
  Emulator, Platform-Tools, and the selected system image. The helper resolves the SDK from
  `ANDROID_HOME`, `ANDROID_SDK_ROOT`, or the platform's default SDK path.
  The original helper's `android-create` returns the AVD name, selected profile
  and image, and the local ADB endpoint and serial after the headless emulator
  boots. Pass the returned `adb.host`, `adb.port`, and `serial` to target that
  boot even if the environment points to another server.

  ```bash
  rtk proxy adb -H '<adb.host>' -P '<adb.port>' -s '<serial>' shell getprop sys.boot_completed
  ```

  The command holds the source resource lock during provisioning and boot
  to prevent concurrent changes to ownership. Active instrumentation in the
  selected guest blocks reuse and shutdown. A task with an existing recorded
  iOS or Android device cannot provision another Android emulator automatically.
  Reuse skips running Android emulators with unverified guest availability
  and checks other matching owned devices. Pass
  `--additional` to request a new instance only after the user approves the
  expanded device list under [Mobile Virtual Devices](../mobile/virtual-devices.md#rules).

- After every agent and test using an execution has stopped, pass its context to
  the original helper's `release` command. Release marks the execution inactive;
  it neither deletes resources nor discards evidence. Do not release an execution
  while another process still needs it.

## Recovery

- On interrupted allocation, retain the record and run context-bearing
  `reconcile` through the original helper before retrying or cleaning, while the
  execution is active; explicitly resume a released execution first. Resolve
  pending allocations before release. Docker reconciliation uses reserved
  ownership labels. An unresolved simulator creation
  without its returned UDID cannot be identified by name: retain the pending
  entry and stop for corroborated identification.
- Android reconciliation checks the reserved AVD's private directory and proof.
  It records owned data (including partial creation) for confirmed cleanup, or
  records absence when no owned data or live instance remains. A missing or
  mismatched proof for an existing directory blocks reconciliation. A boot
  failure retains registered AVD data for safe retry or confirmed cleanup.
- Image builds reserve their expected tags before creation. Reconciliation keeps
  that original evidence; additional tags indicate sharing and preserve the
  image. An interrupted image without its original tag evidence requires
  corroborated recovery rather than adopting every current tag.
  Task-built image preparation requires an explicit `name:tag`, for example
  `task-image:latest`; a registry port alone does not supply a tag. The exact alias
  must be reserved and retained through capture and disposal.
  Each prepared Compose allocation attempts its image build only once. After a
  failed or interrupted build, retain its evidence, dispose its verified resources,
  and prepare a fresh allocation before retrying. Never rebuild with labels or
  tags that already identify captured images.
  Repeating startup revalidates all captured native identities and ownership before
  issuing another `up`. Missing, removed or incomplete allocations require fresh
  preparation; never recreate them under already captured reservation labels.
  The first build/start also rechecks execution activity, provider identity and
  reservation state. Reconciliation can retire unused reservations after preparation;
  those entries cannot provision afterward. Only unused pending reservations may
  create new objects; preserve and recover any native matches before retrying.
- Docker may leave a newly created container's endpoint network IDs empty until
  startup. A stopped, natively owned container can still be recovered when its
  configured network mode exactly matches its recorded network ID and no foreign
  initialized endpoint exists. Recovery does not start it. Running or uncorroborated
  containers must satisfy the existing live-network checks.
- The helper waits briefly for ordinary concurrent writes. A lock still busy
  after that bounded wait is a blocker. Startup reports a held lock immediately.
  Read its owner metadata from the lock file, or from `owner.json` inside a
  legacy lock directory. Verify that the holder has stopped before a deliberate
  stale-lock recovery. Apply the same care to an existing marker staging file
  left by an interrupted write. Preserve both while their ownership is unclear.
  Preserve the last valid JSON on write failure. Do not hand-edit records to
  force cleanup or provision through a substitute manifest.
- A resource marker with a missing artifact is a blocker, as are
  malformed records, changed provider identities, unavailable providers,
  conflicting use, unsafe paths, and unresolved allocations. Tool absence is
  not proof of resource absence. Restore or resolve the original evidence, then
  rerun inspection. A legacy/no-resource plan without a marker or manifest keeps
  file-only cleanup; never discover or adopt resources by name as a fallback.
  Legacy cleanup refuses marked artifact paths that are links or other non-directory
  entries before removing any local records; retain all targets for recovery.
- Use [Cleanup Worktree](../../.agents/skills/cleanup-worktree/SKILL.md) for
  selected-plan cleanup. It owns selection, exclusions, the single complete
  preview, exact confirmation, fresh inspection, and resource-before-worktree
  removal. The helper removes resources only; it never removes worktrees, plans,
  or its JSON artifact. Stop on partial failure and keep the plan, artifact, and
  remaining control context for an exact-ID retry. Preserve shared images and
  report why they remain; retain their ownership evidence.
- Never prune global Docker state, build cache, runtimes, Android SDK images,
  or device sets. Never follow bind mounts or delete their host targets.
  Android provisioning and cleanup refuse mounts at the canonical source
  workspace and along the private AVD path. Cleanup blocks confirmation if a
  running emulator's shutdown identity is unverified.
  Main-checkout execution roots,
  primary repositories, branches, personal devices, and unselected resources
  always survive selected-task cleanup.

## Validation

- Inspect the helper's `--help` for the current command interface. To preview
  all executions/resources of an exact selected set from the original workspace:

  ```bash
  rtk proxy node '<source-workspace>/.ai/scripts/resources/task-resources.mjs' inventory --workspace '<source-workspace>' --plan '.ai/plans/<plan-name>.md'
  ```

  Repeat `--plan` for each selected source plan after subtracting exclusions.
  Keep the exact returned preview for confirmed cleanup; changed evidence
  requires a fresh preview and confirmation.

- Verify init/resume writes only to the selected store's artifact, marker and
  staging file, and lock. Verify distinct execution UUIDs, inherited child
  context, read-only inventory, unchanged cancellation, and refusal of active
  executions. Verify native absence before removing a worktree-local record.
  Mocked tests do not prove actual provider deletion.
- The [README verification map](../../README.md#task-resource-verification-map)
  names maintained commands, states, prerequisites, and known evidence gaps.
