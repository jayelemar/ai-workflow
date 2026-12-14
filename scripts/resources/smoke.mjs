// Explicit native smoke only: never import this file into the fast test suite.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  glob,
  mkdtemp,
  mkdir,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { DockerProvider, ownershipLabels } from "./docker.mjs";
import {
  prepareTrackedImage,
  startDockerContainer,
  startDockerNetwork,
  trackedCompose,
} from "./fixtures.mjs";
import { validateTaskImage } from "./images.mjs";
import { IOSProvider } from "./ios.mjs";
import { AndroidProvider } from "./android.mjs";
import { ResourceManager } from "./manager.mjs";
import { disposeDockerAllocations } from "./disposal.mjs";
import { AndroidConfigurationSchema, ContextSchema } from "./schema.mjs";
import {
  artifactPath,
  initExecution,
  readAllManifests,
  readManifest,
  withSelectionResourceLocks,
} from "./store.mjs";
import { runCLI } from "./task-resources.mjs";

const execute = promisify(execFile);
const selectedPlan = ".ai/plans/selected-task.md";
const excludedPlan = ".ai/plans/excluded-task.md";
const mainPlan = ".ai/plans/main-task.md";
const postgres = "postgres:18.6-bookworm";
const mailpit = "axllent/mailpit:v1.27.8";
const seaweed = "chrislusf/seaweedfs:4.53";

function options(argv) {
  if (argv.length === 1 && argv[0] === "--help") return null;
  const result = {};
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (["--docker", "--ios", "--android"].includes(flag)) {
      if (result.provider) throw new Error("Select exactly one provider");
      result.provider = flag.slice(2);
    } else if (flag === "--ports-only") {
      if (result.portsOnly) throw new Error("Duplicate ports-only option");
      result.portsOnly = true;
    } else if (flag === "--network-only") {
      if (result.networkOnly) throw new Error("Duplicate network-only option");
      result.networkOnly = true;
    } else if (flag === "--recovery-only") {
      if (result.recoveryOnly)
        throw new Error("Duplicate recovery-only option");
      result.recoveryOnly = true;
    } else if (
      [
        "--fixture-id",
        "--device-type",
        "--runtime",
        "--device-profile",
        "--system-image",
      ].includes(flag)
    ) {
      if (result[flag] || !argv[index + 1] || argv[index + 1].startsWith("--"))
        throw new Error(`Missing or duplicate ${flag}`);
      result[flag] = argv[++index];
    } else throw new Error("Unknown smoke argument; use --help");
  }
  if (!result.provider) throw new Error("Select --docker, --ios or --android");
  ContextSchema.shape.executionId.parse(result["--fixture-id"]);
  result["--fixture-id"] = result["--fixture-id"].toLowerCase();
  const dockerChecks = [
    result.portsOnly,
    result.recoveryOnly,
    result.networkOnly,
  ].filter(Boolean);
  if (dockerChecks.length > 1)
    throw new Error("Select only one focused Docker smoke mode");
  if (result.provider !== "docker" && dockerChecks.length)
    throw new Error("Focused Docker checks require Docker");
  if (
    result.provider !== "android" &&
    (result["--device-profile"] || result["--system-image"])
  )
    throw new Error("Android device arguments require --android");
  if (result.provider === "android") {
    AndroidConfigurationSchema.parse({
      deviceProfile: result["--device-profile"],
      systemImage: result["--system-image"],
    });
  }
  if (result.provider === "ios") {
    if (
      !result["--device-type"]?.startsWith(
        "com.apple.CoreSimulator.SimDeviceType.",
      ) ||
      !result["--runtime"]?.startsWith(
        "com.apple.CoreSimulator.SimRuntime.iOS-",
      )
    )
      throw new Error("iOS smoke requires the explicit approved model/runtime");
  } else if (result["--device-type"] || result["--runtime"])
    throw new Error("iOS device arguments require --ios");
  return result;
}

async function git(directory, ...args) {
  try {
    return (
      await execute("rtk", ["proxy", "git", "-C", directory, ...args], {
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "Disposable resource smoke",
          GIT_AUTHOR_EMAIL: "smoke@invalid.example",
          GIT_COMMITTER_NAME: "Disposable resource smoke",
          GIT_COMMITTER_EMAIL: "smoke@invalid.example",
        },
      })
    ).stdout.trim();
  } catch {
    throw new Error("Disposable Git fixture operation failed");
  }
}

async function workspaceFixture(
  fixtureId,
  onCreated,
  { localWorktree = false } = {},
) {
  const workspace = await mkdtemp(
    path.join(
      await realpath(os.tmpdir()),
      `task-resource-smoke-${fixtureId}-` + "$HOME-$$-",
    ),
  );
  onCreated(workspace);
  const workflow = path.join(workspace, ".ai");
  const app = path.join(workspace, "app");
  await mkdir(path.join(workflow, "plans"), { recursive: true });
  await mkdir(app);
  await writeFile(
    path.join(workspace, selectedPlan),
    "# Selected disposable task\n",
  );
  await writeFile(
    path.join(workspace, excludedPlan),
    "# Excluded disposable task\n",
  );
  for (const repository of [workflow, app]) {
    await git(repository, "init", "--initial-branch=smoke-source");
    await writeFile(path.join(repository, "fixture.txt"), `${fixtureId}\n`);
    await git(repository, "add", ".");
    await git(
      repository,
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-m",
      "Disposable smoke fixture",
    );
  }
  if (localWorktree)
    await writeFile(path.join(workspace, mainPlan), "# Disposable main task\n");
  const root = await initExecution({
    workspace,
    plan: localWorktree ? mainPlan : selectedPlan,
    projectName: "Resource Smoke",
  });
  const worktreeRoot = path.join(workspace, ".worktrees", "selected-task");
  await mkdir(worktreeRoot, { recursive: true });
  await git(
    app,
    "worktree",
    "add",
    "-b",
    "smoke-worktree",
    path.join(worktreeRoot, "app"),
  );
  await mkdir(path.join(worktreeRoot, ".ai/plans"), { recursive: true });
  if (localWorktree)
    await writeFile(
      path.join(worktreeRoot, selectedPlan),
      "# Selected disposable task\n",
    );
  const worktree = await initExecution({
    workspace,
    plan: selectedPlan,
    root: worktreeRoot,
  });
  const excluded = await initExecution({
    workspace,
    plan: excludedPlan,
    projectName: "Resource Smoke",
  });
  assert.notEqual(root.executionId, worktree.executionId);
  assert.equal(
    (await readAllManifests(workspace)).length,
    localWorktree ? 3 : 2,
  );
  assert.equal(
    (await readManifest(root)).executions.length,
    localWorktree ? 1 : 2,
  );
  return {
    workspace,
    app,
    worktreeRoot,
    root,
    worktree,
    excluded,
    localWorktree,
  };
}

async function withContext(context, operation) {
  const previous = process.env.TASK_RESOURCES_CONTEXT;
  process.env.TASK_RESOURCES_CONTEXT = JSON.stringify(context);
  try {
    return await operation();
  } finally {
    if (previous === undefined) delete process.env.TASK_RESOURCES_CONTEXT;
    else process.env.TASK_RESOURCES_CONTEXT = previous;
  }
}

async function removeLocalFixture(fixture, manager, preview, result) {
  const { workspace, worktreeRoot, app } = fixture;
  assert.equal(
    preview.stores.find(({ plan }) => plan === selectedPlan).root,
    worktreeRoot,
  );
  await withSelectionResourceLocks(
    workspace,
    preview.plans,
    async () => {
      await manager.verifyFileCleanupUnlocked(preview, result);
      await git(app, "worktree", "remove", path.join(worktreeRoot, "app"));
      await rm(worktreeRoot, { recursive: true });
      await rm(path.join(workspace, selectedPlan));
    },
    { fileCleanup: true },
  );
  await assert.rejects(stat(worktreeRoot), { code: "ENOENT" });
  await assert.rejects(stat(artifactPath(workspace, selectedPlan)), {
    code: "ENOENT",
  });
}

async function dockerNetworkSmoke(fixture) {
  const { root, worktree, excluded, workspace, worktreeRoot } = fixture;
  const manager = new ResourceManager();
  const selected = await withContext(worktree, () => startDockerNetwork());
  const unselected = await withContext(excluded, () => startDockerNetwork());
  const provider = await manager.docker.identity();
  const record = artifactPath(worktreeRoot, selectedPlan);
  assert.ok(await stat(record));
  await assert.rejects(stat(artifactPath(workspace, selectedPlan)), {
    code: "ENOENT",
  });
  for (const context of [root, worktree, excluded])
    await manager.release(context);
  const preview = await manager.inventory(workspace, [mainPlan, selectedPlan]);
  assert.equal(preview.resources[0].entry.locator.id, selected.getId());
  assert.equal((await manager.cleanup(preview, "CANCEL")).cancelled, true);
  assert.deepEqual(
    await manager.inventory(workspace, [mainPlan, selectedPlan]),
    preview,
  );
  const result = await manager.cleanup(preview, "PROCEED_CLEAN_UP");
  assert.equal(
    await manager.docker.inspect("network", selected.getId(), provider),
    null,
  );
  assert.ok(
    await manager.docker.inspect("network", unselected.getId(), provider),
  );
  await removeLocalFixture(fixture, manager, preview, result);
  const excludedPreview = await manager.inventory(workspace, [excludedPlan]);
  await manager.cleanup(excludedPreview, "PROCEED_CLEAN_UP");
  assert.equal(
    await manager.docker.inspect("network", unselected.getId(), provider),
    null,
  );
  return {
    nativeIds: { selected: selected.getId(), excluded: unselected.getId() },
    checks: {
      cancel: true,
      mixedCleanup: true,
      excludedSurvivedSelection: true,
      localRecordRemovedLast: true,
    },
  };
}

function labelArgs(labels) {
  return Object.entries(labels).flatMap(([key, value]) => [
    "--label",
    `${key}=${value}`,
  ]);
}

async function dockerRecoverySmoke(fixture) {
  const docker = new DockerProvider();
  const manager = new ResourceManager({ docker });
  const provider = await docker.identity();
  const command = docker.command.bind(docker);
  const observed = [];
  for (const [context, route] of [
    [fixture.root, "reconcile"],
    [fixture.worktree, "dispose"],
  ]) {
    const before = new Set(
      (await readManifest(context)).resources.map((entry) => entry.id),
    );
    let nativeId;
    docker.command = async (args, ...rest) => {
      if (args[0] === "container" && args[1] === "start") {
        nativeId = args[2];
        throw new Error("Deliberate disposable startup interruption");
      }
      return command(args, ...rest);
    };
    try {
      await assert.rejects(
        startDockerContainer(
          { image: mailpit },
          {
            manager,
            getContext: () => context,
          },
        ),
        /disposable startup interruption/,
      );
    } finally {
      docker.command = command;
    }
    assert.match(nativeId, /^[a-f0-9]{64}$/);
    const manifest = await readManifest(context);
    const resources = manifest.resources.filter(
      (entry) => !before.has(entry.id),
    );
    const network = resources.find((entry) => entry.kind === "network");
    const container = resources.find((entry) => entry.kind === "container");
    const actual = await docker.inspect("container", nativeId, provider);
    assert.equal(actual.running, false);
    assert.equal(actual.networkMode, network.locator.id);
    assert.equal(container.state, "pending");
    const endpointIds = Object.values(actual.networks ?? {}).map(
      (network) => network.NetworkID,
    );
    if (route === "reconcile") await manager.reconcile(context);
    await disposeDockerAllocations(
      context,
      resources.map((entry) => entry.id),
      { manager },
    );
    const completed = (await readManifest(context)).resources.filter(
      (entry) => !before.has(entry.id),
    );
    assert.ok(completed.every((entry) => entry.state === "removed"));
    for (const entry of completed)
      assert.equal(
        await docker.inspect(
          entry.kind,
          entry.kind === "volume" ? entry.locator.name : entry.locator.id,
          provider,
        ),
        null,
      );
    observed.push({
      route,
      endpointIdsBeforeRecovery: endpointIds,
      nativeId,
      removed: completed.length,
    });
  }
  for (const context of [fixture.root, fixture.worktree, fixture.excluded])
    await manager.release(context);
  return {
    observed,
    checks: {
      stoppedContainerIdentity: true,
      configuredNetworkCorroborated: true,
      reconciliationRecovery: true,
      boundDisposalRecovery: true,
      fixtureResourcesAbsent: true,
    },
  };
}

async function dockerPortSmoke(fixture) {
  const { workspace, root, worktree, excluded } = fixture;
  const docker = new DockerProvider();
  const manager = new ResourceManager({ docker });
  const provider = await docker.identity();
  const file = path.join(workspace, "compose.ports.yaml");
  const buildDirectory = path.join(workspace, "generic-compose-build");
  await mkdir(buildDirectory);
  await writeFile(
    path.join(buildDirectory, "Dockerfile"),
    `FROM ${mailpit}\nVOLUME /fixture-data\n`,
    { flag: "wx", mode: 0o600 },
  );
  const originalSource = `services:\n  Worker.B:\n    build: ${JSON.stringify(buildDirectory.replaceAll("$", () => "$$"))}\n    environment:\n      SNAPSHOT_LITERAL: 'before$$runtime'\n    volumes:\n      - data:/fixture-data\n    ports:\n      - "127.0.0.1:8025:8025"\nvolumes:\n  data: {}\n`;
  const stacks = [];
  for (const context of [root, excluded]) {
    await writeFile(file, originalSource, { mode: 0o600 });
    const stack = await withContext(context, () =>
      trackedCompose({
        directory: workspace,
        files: [file],
        project: "shared-port-control",
      }),
    );
    // Allocation must consume the checked snapshot, even if callers edit source.
    await writeFile(file, "[changed source must never be reread\n");
    await stack.up();
    const manifest = await readManifest(context);
    const container = manifest.resources.find(
      (entry) => entry.kind === "container",
    );
    const actual = await docker.inspect(
      "container",
      container.locator.id,
      provider,
    );
    assert.equal(actual.labels["ai.workspace"], workspace);
    assert.deepEqual(manifest.resources.map((entry) => entry.kind).sort(), [
      "container",
      "image",
      "network",
      "volume",
    ]);
    assert.ok(manifest.resources.every((entry) => entry.state === "present"));
    assert.match(
      stack.project,
      /^resource-smoke-(selected|excluded)-task-compose-[a-f0-9]{12}$/,
    );
    for (const entry of manifest.resources) {
      if (entry.kind === "image") {
        const image = await docker.inspect("image", entry.locator.id, provider);
        assert.deepEqual(image.tags, [`${stack.project}-worker-b-0:task`]);
      } else {
        const identity =
          entry.kind === "volume" ? entry.locator.name : entry.locator.id;
        const name = (
          await docker.command(
            [entry.kind, "inspect", "--format", "{{.Name}}", identity],
            provider.endpoint,
          )
        ).replace(/^\//, "");
        assert.ok(
          name.startsWith(stack.project),
          `Unexpected Compose ${entry.kind} name: ${name}`,
        );
      }
    }
    const binding = actual.ports["8025/tcp"][0];
    const publication = `${binding.HostIp}:${binding.HostPort}`;
    const environment = JSON.parse(
      await docker.command(
        [
          "container",
          "inspect",
          "--format",
          "{{json .Config.Env}}",
          container.locator.id,
        ],
        provider.endpoint,
      ),
    );
    assert.ok(environment.includes("SNAPSHOT_LITERAL=before$runtime"));
    assert.match(publication, /^127\.0\.0\.1:[1-9][0-9]{0,4}$/);
    stacks.push({
      project: stack.project,
      publication,
      manifest,
    });
  }
  assert.notEqual(stacks[0].manifest.taskId, stacks[1].manifest.taskId);
  assert.notEqual(stacks[0].project, stacks[1].project);
  assert.notEqual(stacks[0].publication, stacks[1].publication);
  const identities = stacks.map((stack) =>
    stack.manifest.resources.map((entry) =>
      entry.kind === "volume" ? entry.locator.name : entry.locator.id,
    ),
  );
  assert.equal(
    identities[0].some((id) => identities[1].includes(id)),
    false,
  );
  // Both stacks are still running when their distinct native ports are checked.
  for (const context of [root, worktree, excluded])
    await manager.release(context);
  const preview = await manager.inventory(workspace, [
    selectedPlan,
    excludedPlan,
  ]);
  await manager.cleanup(preview, "PROCEED_CLEAN_UP");
  for (const stack of stacks)
    for (const entry of stack.manifest.resources)
      assert.equal(
        await docker.inspect(
          entry.kind,
          entry.kind === "volume" ? entry.locator.name : entry.locator.id,
          provider,
        ),
        null,
      );
  return {
    publications: stacks.map(({ project, publication }) => ({
      project,
      publication,
    })),
    checks: {
      readableComposeNamesAndBuildTags: true,
      simultaneousTaskPortIsolation: true,
      distinctOwnedResources: true,
      builtImageDeclaredStorageTracked: true,
      checkedSourceSnapshotUsed: true,
      literalEnvironmentPreserved: true,
      literalWorkspaceOwnershipPreserved: true,
      fixtureResourcesAbsent: true,
    },
  };
}

async function dockerSmoke(fixture, fixtureId) {
  const { workspace, root, worktree, excluded } = fixture;
  const docker = new DockerProvider();
  const manager = new ResourceManager({ docker });
  const provider = await docker.identity();
  const smokeLabels = { "ai.smoke.fixture": fixtureId };
  const fixtureOnly = [];
  const persistFixtureOnly = () =>
    writeFile(
      path.join(workspace, "smoke-fixtures.json"),
      `${JSON.stringify({ fixtureId, provider, resources: fixtureOnly }, null, 2)}\n`,
      { mode: 0o600 },
    );
  const imageTag = `ai-smoke-${fixtureId}:task`;
  const sharedTag = `ai-smoke-${fixtureId}:fixture-shared`;
  if ((await docker.list("image", provider, [`reference=${sharedTag}`])).length)
    throw new Error(
      "Fixture shared image tag already exists; use a fresh fixture UUID",
    );
  const selected = () => manager.inventory(workspace, [selectedPlan]);
  const allPresent = async (manifest) => {
    for (const entry of manifest.resources) {
      if (entry.state === "removed") continue;
      assert.equal(entry.state, "present");
      const actual = await docker.inspect(
        entry.kind,
        entry.kind === "volume" ? entry.locator.name : entry.locator.id,
        provider,
      );
      assert.ok(actual);
      if (entry.kind === "container") assert.equal(actual.running, true);
    }
  };
  const trackedContainer = (context, image, configuration = {}) =>
    withContext(context, () =>
      startDockerContainer({ image, ...configuration }),
    );
  const trackedNetwork = (context) =>
    withContext(context, () => startDockerNetwork());
  const fixtureContainer = async (args, { createOnly = false } = {}) => {
    // Negative controls are deliberately outside task ownership. Their own
    // creation labels and exact IDs are retained separately for safe teardown.
    const id = await docker.command(
      [
        "container",
        ...(createOnly ? ["create"] : ["run", "--detach"]),
        ...labelArgs(smokeLabels),
        ...args,
        mailpit,
      ],
      provider.endpoint,
    );
    assert.match(id, /^[a-f0-9]{64}$/);
    const record = { kind: "container", id, created: null };
    fixtureOnly.push(record);
    await persistFixtureOnly();
    const actual = await docker.inspect("container", id, provider);
    assert.ok(actual);
    record.created = actual.created;
    record.volumes = actual.mounts
      .filter((mount) => mount.Type === "volume")
      .map((mount) => mount.Name);
    await persistFixtureOnly();
    assert.ok(
      actual.mounts.every(
        (mount) =>
          mount.Type !== "volume" ||
          args.some((arg) => arg.includes(`source=${mount.Name},`)),
      ),
    );
    return record;
  };
  const removeFixtureOnly = async (record) => {
    const actual = await docker.inspect(record.kind, record.id, provider);
    if (!actual) return;
    assert.equal(actual.labels?.["ai.smoke.fixture"], fixtureId);
    assert.equal(actual.created, record.created);
    assert.equal(actual.labels?.["ai.task"], undefined);
    if (record.kind === "volume") {
      assert.ok(
        !(await docker.containers(provider)).some((container) =>
          container.mounts.some((mount) => mount.Name === record.id),
        ),
      );
    }
    await docker.command(
      record.kind === "container"
        ? ["container", "rm", "--force", record.id]
        : ["volume", "rm", record.id],
      provider.endpoint,
    );
    assert.equal(await docker.inspect(record.kind, record.id, provider), null);
    record.removed = true;
    await persistFixtureOnly();
  };

  // Resolve only the explicit fixture images through the normal local-cache
  // and exact-reference pull path.
  for (const image of [postgres, mailpit, seaweed])
    await validateTaskImage({ manager, context: root, provider, image });
  const rootNetwork = await trackedNetwork(root);
  const worktreeNetwork = await trackedNetwork(worktree);
  assert.notEqual(rootNetwork.getId(), worktreeNetwork.getId());
  for (const network of [rootNetwork, worktreeNetwork]) {
    assert.match(
      network.getName(),
      /^resource-smoke-selected-task-network-[a-f0-9]{12}$/,
    );
    assert.equal(
      await docker.command(
        ["network", "inspect", "--format", "{{.Name}}", network.getId()],
        provider.endpoint,
      ),
      network.getName(),
    );
  }
  const volumeReservation = await manager.reserve(root, "volume", provider);
  const namedVolume = `ai-smoke-${fixtureId}-data`;
  if (await docker.inspect("volume", namedVolume, provider))
    throw new Error(
      "Fixture data volume already exists; use a fresh fixture UUID",
    );
  await docker.command(
    [
      "volume",
      "create",
      ...labelArgs({ ...smokeLabels, ...volumeReservation.labels }),
      namedVolume,
    ],
    provider.endpoint,
  );
  await manager.captureDocker(root, volumeReservation.entry.id, namedVolume);
  const database = await trackedContainer(root, postgres, {
    networkId: rootNetwork.getId(),
    environment: { POSTGRES_HOST_AUTH_METHOD: "trust" },
    ports: [5432],
  });
  assert.match(
    database.getName(),
    /^resource-smoke-selected-task-postgres-[a-f0-9]{12}$/,
  );
  assert.equal(
    (
      await docker.command(
        ["container", "inspect", "--format", "{{.Name}}", database.getId()],
        provider.endpoint,
      )
    ).replace(/^\//, ""),
    database.getName(),
  );
  const databaseNative = await docker.inspect(
    "container",
    database.getId(),
    provider,
  );
  assert.ok(databaseNative.mounts.some((mount) => mount.Type === "volume"));
  for (const mount of databaseNative.mounts.filter(
    (mount) => mount.Type === "volume",
  ))
    assert.match(
      mount.Name,
      /^resource-smoke-selected-task-volume-[0-9]+-[a-f0-9]{12}$/,
    );
  await trackedContainer(root, seaweed, {
    networkId: rootNetwork.getId(),
    volumeMounts: [{ source: namedVolume, target: "/data" }],
    command: ["mini", "-dir=/data"],
  });
  const rootMail = await trackedContainer(root, mailpit, {
    networkId: rootNetwork.getId(),
    ports: [8025],
  });
  const worktreeMail = await trackedContainer(worktree, mailpit, {
    networkId: worktreeNetwork.getId(),
    ports: [8025],
  });
  assert.equal(rootMail.getHost(), "127.0.0.1");
  assert.notEqual(
    rootMail.getMappedPort(8025),
    worktreeMail.getMappedPort(8025),
  );
  const normalTeardown = await trackedContainer(root, mailpit);
  await normalTeardown.stop({ remove: false });
  assert.equal(
    (await docker.inspect("container", normalTeardown.getId(), provider))
      .running,
    false,
  );
  await normalTeardown.stop();
  assert.equal(
    await docker.inspect("container", normalTeardown.getId(), provider),
    null,
  );
  const imageBuild = await withContext(root, () =>
    prepareTrackedImage(imageTag),
  );
  const buildDirectory = path.join(workspace, "image-build");
  await mkdir(buildDirectory);
  await writeFile(
    path.join(buildDirectory, "Dockerfile"),
    `FROM ${mailpit}\nLABEL ai.smoke.fixture="${fixtureId}"\n`,
  );
  await docker.command(
    [
      "image",
      "build",
      "--pull=false",
      ...labelArgs(imageBuild.labels),
      "--tag",
      imageTag,
      buildDirectory,
    ],
    provider.endpoint,
  );
  await imageBuild.complete();
  const excludedNetwork = await trackedNetwork(excluded);
  await trackedContainer(excluded, mailpit, {
    networkId: excludedNetwork.getId(),
  });
  const unrelatedVolume = `ai-smoke-${fixtureId}-unrelated`;
  if (await docker.inspect("volume", unrelatedVolume, provider))
    throw new Error(
      "Fixture unrelated volume already exists; use a fresh fixture UUID",
    );
  // Names are known before allocation; only a subsequent exact label/creation
  // check can authorize their deletion.
  const unrelatedRecord = {
    kind: "volume",
    id: unrelatedVolume,
    created: null,
  };
  fixtureOnly.push(unrelatedRecord);
  await persistFixtureOnly();
  await docker.command(
    ["volume", "create", ...labelArgs(smokeLabels), unrelatedVolume],
    provider.endpoint,
  );
  const unrelatedActual = await docker.inspect(
    "volume",
    unrelatedVolume,
    provider,
  );
  unrelatedRecord.created = unrelatedActual.created;
  await persistFixtureOnly();
  const unrelatedContainer = await fixtureContainer([
    "--network",
    "none",
    "--mount",
    `type=volume,source=${unrelatedVolume},target=/fixture`,
  ]);
  for (const context of [root, worktree]) await manager.release(context);
  const initial = await readManifest(root);
  const databaseEntry = initial.resources.find(
    (entry) =>
      entry.kind === "container" && entry.locator?.id === database.getId(),
  );
  assert.ok(
    initial.resources.some(
      (entry) =>
        entry.kind === "volume" &&
        entry.dependencies.includes(databaseEntry.id) &&
        /^resource-smoke-selected-task-volume-[0-9]+-[a-f0-9]{12}$/.test(
          entry.locator.name,
        ),
    ),
  );
  assert.ok(
    initial.resources.some(
      (entry) => entry.kind === "volume" && entry.locator.name === namedVolume,
    ),
  );
  assert.ok(
    initial.resources
      .filter((entry) => entry.executionId === root.executionId)
      .every(
        (entry) =>
          !initial.resources.some(
            (other) =>
              other.executionId === worktree.executionId &&
              JSON.stringify(other.locator) === JSON.stringify(entry.locator),
          ),
      ),
  );
  const excludedManifest = await readManifest(excluded);
  assert.ok(excludedManifest.executions.some(({ active }) => active));
  const excludedSnapshot = JSON.stringify(excludedManifest);
  await assert.rejects(
    manager.inventory(workspace, [selectedPlan, excludedPlan]),
    /excluded-task\.md.*still active/,
  );
  const firstPreview = await selected();
  assert.equal((await manager.cleanup(firstPreview, "CANCEL")).cancelled, true);
  assert.deepEqual(await selected(), firstPreview);
  await allPresent(initial);

  // A real newly allocated network invalidates the previous confirmation.
  await manager.resumeExecution({
    workspace,
    plan: selectedPlan,
    resume: root.executionId,
  });
  await trackedNetwork(root);
  await manager.release(root);
  await assert.rejects(
    manager.cleanup(firstPreview, "PROCEED_CLEAN_UP"),
    /inventory changed/,
  );
  await allPresent(await readManifest(root));

  // Attach a fixture-only container to owned storage/network. Cleanup must block.
  const attachment = await fixtureContainer([
    "--network",
    rootNetwork.getId(),
    "--mount",
    `type=volume,source=${namedVolume},target=/fixture`,
  ]);
  await assert.rejects(selected(), /another container/);
  await allPresent(await readManifest(root));
  await removeFixtureOnly(attachment);

  const stopped = await fixtureContainer(["--network", rootNetwork.getId()]);
  await docker.command(
    ["container", "stop", "--time", "0", stopped.id],
    provider.endpoint,
  );
  const stoppedBefore = await docker.inspect("container", stopped.id, provider);
  assert.equal(stoppedBefore.running, false);
  const stoppedNetwork = await docker.inspect(
    "network",
    rootNetwork.getId(),
    provider,
  );
  const stoppedWithoutLiveEndpoint = !Object.hasOwn(
    stoppedNetwork.containers ?? {},
    stopped.id,
  );
  await assert.rejects(selected(), /network is used by another container/);
  assert.ok(await docker.inspect("network", rootNetwork.getId(), provider));
  assert.equal(
    (await docker.inspect("container", stopped.id, provider)).created,
    stopped.created,
  );
  await removeFixtureOnly(stopped);

  // Docker can retain an ID-keyed secondary endpoint with no native endpoint
  // ID until first start. Keep the primary network outside the selected scope.
  const secondary = await fixtureContainer(
    ["--network", excludedNetwork.getId(), "--network", rootNetwork.getId()],
    { createOnly: true },
  );
  const configured = await docker.inspect("container", secondary.id, provider);
  assert.equal(configured.running, false);
  assert.notEqual(configured.networkMode, rootNetwork.getId());
  const secondaryConfiguredById =
    configured.networks?.[rootNetwork.getId()]?.NetworkID === "";
  const secondaryWithoutLiveEndpoint = !Object.hasOwn(
    (await docker.inspect("network", rootNetwork.getId(), provider))
      .containers ?? {},
    secondary.id,
  );
  assert.equal(secondaryWithoutLiveEndpoint, true);
  await assert.rejects(selected(), /network is used by another container/);
  assert.ok(await docker.inspect("network", rootNetwork.getId(), provider));
  await removeFixtureOnly(secondary);

  const imageEntry = (await readManifest(root)).resources.find(
    (entry) => entry.kind === "image",
  );
  await docker.command(
    ["image", "tag", imageEntry.locator.id, sharedTag],
    provider.endpoint,
  );
  const sharedPreview = await selected();
  assert.equal(
    sharedPreview.resources.find(
      (resource) => resource.entry.id === imageEntry.id,
    ).state,
    "preserved",
  );
  let injected = false;
  const failingDocker = new DockerProvider();
  const nativeRemove = failingDocker.remove.bind(failingDocker);
  failingDocker.remove = async (entry) => {
    if (!injected && entry.id === volumeReservation.entry.id) {
      injected = true;
      throw new Error("Deliberate single fixture removal failure");
    }
    return nativeRemove(entry);
  };
  const failingManager = new ResourceManager({ docker: failingDocker });
  await assert.rejects(
    failingManager.cleanup(sharedPreview, "PROCEED_CLEAN_UP"),
    (error) => {
      assert.ok(error.removed.length > 0);
      return /Deliberate single fixture removal failure/.test(error.message);
    },
  );
  assert.equal(injected, true);
  await withSelectionResourceLocks(
    workspace,
    [selectedPlan],
    () =>
      assert.rejects(
        manager.verifyFileCleanupUnlocked(sharedPreview, null),
        /Complete confirmed resource cleanup/,
      ),
    { fileCleanup: true },
  );
  assert.ok(await stat(path.join(workspace, selectedPlan)));
  assert.ok(await stat(path.join(fixture.worktreeRoot, "app")));
  assert.ok(
    await stat(
      path.join(workspace, ".ai/artifacts/selected-task/resources.json"),
    ),
  );
  assert.ok(await docker.inspect("volume", namedVolume, provider));
  assert.ok(
    (await readManifest(root)).resources.some(
      (entry) => entry.state === "removed",
    ),
  );
  const retry = await manager.cleanup(await selected(), "PROCEED_CLEAN_UP");
  assert.equal(retry.preserved.length, 1);
  assert.equal(retry.preserved[0].entry.id, imageEntry.id);
  assert.ok(await docker.inspect("image", imageEntry.locator.id, provider));
  await docker.command(["image", "rm", sharedTag], provider.endpoint);
  const finalPreview = await selected();
  const finalResult = await manager.cleanup(finalPreview, "PROCEED_CLEAN_UP");
  await withSelectionResourceLocks(
    workspace,
    [selectedPlan],
    () => manager.verifyFileCleanupUnlocked(finalPreview, finalResult),
    { fileCleanup: true },
  );
  const completed = await readManifest(root);
  assert.ok(completed.resources.every((entry) => entry.state === "removed"));
  for (const resource of (await selected()).resources)
    assert.equal(resource.state, "absent");
  assert.equal(JSON.stringify(await readManifest(excluded)), excludedSnapshot);
  await allPresent(await readManifest(excluded));
  assert.equal(
    (await docker.inspect("container", unrelatedContainer.id, provider))
      .created,
    unrelatedContainer.created,
  );
  assert.equal(
    (await docker.inspect("volume", unrelatedVolume, provider)).created,
    unrelatedActual.created,
  );
  const preserved = {
    excluded: (await readManifest(excluded)).resources.length,
    unrelated: 2,
    sharedImagesDuringRetry: retry.preserved.length,
  };
  // Only now remove the explicitly excluded and fixture-only survivors we created.
  await manager.release(excluded);
  await manager.cleanup(
    await manager.inventory(workspace, [excludedPlan]),
    "PROCEED_CLEAN_UP",
  );
  for (const record of fixtureOnly.filter(
    (record) => record.kind === "container",
  ))
    await removeFixtureOnly(record);
  for (const record of fixtureOnly.filter((record) => record.kind === "volume"))
    await removeFixtureOnly(record);
  return {
    nativeIds: completed.resources.map((entry) => ({
      kind: entry.kind,
      id: entry.kind === "volume" ? entry.locator.name : entry.locator.id,
    })),
    preserved,
    stoppedWithoutLiveEndpoint,
    secondaryWithoutLiveEndpoint,
    secondaryConfiguredById,
    checks: {
      rootWorktreeIsolation: true,
      automaticTracking: true,
      readableStandaloneNames: true,
      genericDockerFixtures: true,
      simultaneousFixturePortIsolation: true,
      normalFixtureTeardown: true,
      cancel: true,
      stalePreview: true,
      attachmentBlock: true,
      stoppedNetworkAttachmentBlock: true,
      configuredSecondaryNetworkBlock: true,
      sharedImage: true,
      partialFailureRetry: true,
      fileGateAfterRecovery: true,
      excludedExecutionStayedActive: true,
      selectedAbsent: true,
      excludedUnrelatedPreserved: true,
      fixtureSurvivorsRemoved: true,
    },
  };
}

async function iosSmoke(fixture, configuration) {
  const { workspace, root, worktree, excluded } = fixture;
  const ios = new IOSProvider();
  const manager = new ResourceManager({ ios });
  const provider = await ios.identity();
  const before = await ios.devices(provider);
  const beforeDevices = Object.entries(before.devices)
    .flatMap(([runtime, devices]) =>
      devices.map((device) => ({
        udid: device.udid,
        runtime,
        deviceType: device.deviceTypeIdentifier,
        name: device.name,
        state: device.state,
      })),
    )
    .sort((a, b) => a.udid.localeCompare(b.udid));
  assert.ok(
    beforeDevices.length > 0,
    "A separate pre-existing device is required as preservation evidence",
  );
  const runtimeIdentities = (runtimes) =>
    runtimes
      .map((runtime) => ({
        identifier: runtime.identifier,
        name: runtime.name,
        version: runtime.version,
        buildversion: runtime.buildversion,
        isAvailable: runtime.isAvailable,
        runtimeRoot: runtime.runtimeRoot,
        bundlePath: runtime.bundlePath,
      }))
      .sort((left, right) => left.identifier.localeCompare(right.identifier));
  const runtimeSnapshot = runtimeIdentities(before.runtimes);
  assert.ok(
    before.devicetypes.some(
      (type) => type.identifier === configuration["--device-type"],
    ),
  );
  assert.ok(
    before.runtimes.some(
      (runtime) =>
        runtime.identifier === configuration["--runtime"] &&
        runtime.isAvailable,
    ),
  );
  const locator = await manager.createSimulator(root, {
    deviceType: configuration["--device-type"],
    runtime: configuration["--runtime"],
  });
  const reused = await manager.createSimulator(root, {
    deviceType: configuration["--device-type"],
    runtime: configuration["--runtime"],
  });
  assert.deepEqual(reused, locator);
  assert.ok(!beforeDevices.some((device) => device.udid === locator.udid));
  assert.equal(locator.deviceType, configuration["--device-type"]);
  assert.equal(locator.runtime, configuration["--runtime"]);
  const model = before.devicetypes.find(
    (type) => type.identifier === locator.deviceType,
  );
  const baseName = `Resource Smoke · selected-task · ${model.name}`;
  const priorNames = new Set(beforeDevices.map((device) => device.name));
  let expectedName = baseName;
  for (let suffix = 2; priorNames.has(expectedName); suffix++)
    expectedName = `${baseName} (${suffix})`;
  assert.equal(locator.name, expectedName);
  assert.equal((await ios.inspect({ locator, provider })).name, expectedName);
  const created = await ios.devices(provider);
  const createdIds = Object.values(created.devices)
    .flat()
    .map((device) => device.udid);
  assert.deepEqual(
    createdIds.filter(
      (id) => !beforeDevices.some((device) => device.udid === id),
    ),
    [locator.udid],
  );
  assert.equal(
    Object.values(created.devices)
      .flat()
      .filter((device) => device.name === locator.name).length,
    1,
  );
  const manifest = await readManifest(root);
  assert.equal(manifest.resources.length, 1);
  assert.deepEqual(manifest.resources[0].locator, locator);
  const control = beforeDevices[0];
  const forged = {
    ...manifest.resources[0],
    locator: {
      udid: control.udid,
      deviceType: control.deviceType,
      runtime: control.runtime,
      name: control.name,
    },
  };
  await assert.rejects(ios.verify(forged, { workspace }), /ownership/i);
  assert.equal(
    (await ios.verify(manifest.resources[0], { workspace })).state,
    "present",
  );
  for (const context of [root, worktree, excluded])
    await manager.release(context);
  const preview = await manager.inventory(workspace, [selectedPlan]);
  assert.equal((await manager.cleanup(preview, "CANCEL")).cancelled, true);
  assert.equal(
    (await ios.verify(manifest.resources[0], { workspace })).state,
    "present",
  );
  assert.deepEqual(await manager.inventory(workspace, [selectedPlan]), preview);
  await manager.cleanup(preview, "PROCEED_CLEAN_UP");
  assert.equal(
    (await ios.verify(manifest.resources[0], { workspace })).state,
    "absent",
  );
  const after = await ios.devices(provider);
  const afterDevices = Object.entries(after.devices)
    .flatMap(([runtime, devices]) =>
      devices.map((device) => ({
        udid: device.udid,
        runtime,
        deviceType: device.deviceTypeIdentifier,
        name: device.name,
        state: device.state,
      })),
    )
    .sort((a, b) => a.udid.localeCompare(b.udid));
  assert.deepEqual(afterDevices, beforeDevices);
  assert.deepEqual(runtimeIdentities(after.runtimes), runtimeSnapshot);
  return {
    nativeIds: [{ kind: "ios-simulator", ...locator }],
    preserved: {
      priorDevices: beforeDevices.length,
      runtimes: after.runtimes.length,
    },
    checks: {
      exactlyOneDedicatedDevice: true,
      sameExecutionReuse: true,
      metadataTracking: true,
      cancel: true,
      proceed: true,
      selectedAbsent: true,
      priorDevicesRuntimesUnchanged: true,
      forgedExistingDeviceRefused: true,
    },
  };
}

async function installedAndroidImages(sdkRoot) {
  const packages = new Map();
  const imagesRoot = path.join(sdkRoot, "system-images");
  for await (const metadata of glob("android-*/*/*/package.xml", {
    cwd: imagesRoot,
  })) {
    const relative = path.dirname(metadata);
    const directory = path.join(imagesRoot, relative);
    const files = (await readdir(directory))
      .filter((file) => file.endsWith(".img"))
      .sort();
    const imageFiles = await Promise.all(
      files.map(async (file) => [
        file,
        (await stat(path.join(directory, file))).size,
      ]),
    );
    packages.set(
      ["system-images", ...relative.split(path.sep)].join(";"),
      imageFiles,
    );
  }
  return packages;
}

async function androidSmoke(fixture, configuration) {
  const { workspace, root, worktreeRoot, worktree, excluded } = fixture;
  const android = new AndroidProvider();
  const manager = new ResourceManager({ android });
  const provider = await android.identity();
  const existingAVDs = () =>
    android.command(provider, "emulator", ["-list-avds"]);
  const runningEmulators = async () => {
    const serials = (await android.command(provider, "adb", ["devices"]))
      .split(/\r?\n/)
      .flatMap((line) => line.match(/^emulator-\d+(?=\s)/) ?? []);
    // ADB can retain an offline transport after its emulator has exited.
    // Compare running console identities rather than transport status.
    const running = await Promise.all(
      serials.map(async (serial) => {
        const reply = await android
          .command(provider, "adb", ["-s", serial, "emu", "avd", "name"])
          .catch(() => "");
        const [name, status] = reply.split(/\r?\n/);
        return name && status === "OK" ? `${serial}\t${name}` : null;
      }),
    );
    return running.filter(Boolean).sort();
  };
  const before = await existingAVDs();
  const runningBefore = await runningEmulators();
  const imagesBefore = await installedAndroidImages(provider.sdkRoot);
  assert.ok(
    imagesBefore.get(configuration["--system-image"])?.length,
    "Android smoke requires the selected SDK image and its disk files",
  );
  assert.ok(
    before,
    "Android smoke requires an existing AVD to check preservation",
  );
  const args = [
    "android-create",
    "--device-profile",
    configuration["--device-profile"],
    "--system-image",
    configuration["--system-image"],
  ];
  const create = async () => {
    let result;
    await runCLI(args, {
      manager,
      environment: { TASK_RESOURCES_CONTEXT: JSON.stringify(worktree) },
      output: (value) => {
        result = JSON.parse(value);
      },
    });
    return result;
  };
  const locator = await create();
  assert.match(locator.serial, /^emulator-\d+$/);
  const { stdout: boot } = await execute(
    "rtk",
    [
      "proxy",
      path.join(provider.sdkRoot, "platform-tools/adb"),
      "-H",
      locator.adb.host,
      "-P",
      String(locator.adb.port),
      "-s",
      locator.serial,
      "shell",
      "getprop",
      "sys.boot_completed",
    ],
    {
      env: {
        ...process.env,
        ADB_SERVER_SOCKET: "tcp:127.0.0.1:1",
        ANDROID_ADB_SERVER_ADDRESS: "127.0.0.1",
        ANDROID_ADB_SERVER_PORT: "1",
      },
      timeout: 8000,
    },
  );
  assert.equal(boot.trim(), "1");
  assert.deepEqual(await create(), locator);
  const record = await readManifest(worktree);
  assert.equal(record.resources.length, 1);
  assert.equal(record.resources[0].executionId, worktree.executionId);
  const [{ id }] = record.resources;
  const nativeRoot = path.join(
    path.dirname(artifactPath(worktreeRoot, selectedPlan)),
    `android-${id}`,
  );
  assert.ok(await stat(path.join(nativeRoot, "android-owner.json")));
  assert.ok(await stat(path.join(nativeRoot, "avd", `${locator.name}.avd`)));
  await assert.rejects(stat(artifactPath(workspace, selectedPlan)), {
    code: "ENOENT",
  });
  for (const context of [root, worktree, excluded])
    await manager.release(context);
  const resumed = await manager.resumeExecution({
    workspace,
    plan: worktree.plan,
    root: path.join(workspace, ".worktrees", "selected-task"),
    resume: worktree.executionId,
  });
  assert.deepEqual(resumed, worktree);
  assert.deepEqual(await create(), locator);
  await manager.release(worktree);
  const preview = await manager.inventory(workspace, [selectedPlan]);
  assert.equal(preview.resources[0].serial, locator.serial);
  assert.equal((await manager.cleanup(preview, "CANCEL")).cancelled, true);
  assert.deepEqual(await manager.inventory(workspace, [selectedPlan]), preview);
  const result = await manager.cleanup(preview, "PROCEED_CLEAN_UP");
  assert.deepEqual(result.removed, [id]);
  await assert.rejects(stat(path.join(nativeRoot, "avd")), { code: "ENOENT" });
  assert.equal(
    (await manager.inventory(workspace, [selectedPlan])).resources[0].state,
    "absent",
  );
  if ((await existingAVDs()) !== before)
    throw new Error("Existing Android AVD inventory changed during the smoke");
  if (!isDeepStrictEqual(await runningEmulators(), runningBefore))
    throw new Error(
      "Running Android emulator inventory changed during the smoke",
    );
  if (
    !isDeepStrictEqual(
      await installedAndroidImages(provider.sdkRoot),
      imagesBefore,
    )
  )
    throw new Error(
      "Installed Android SDK image inventory changed during the smoke",
    );
  await removeLocalFixture(fixture, manager, preview, result);
  return {
    nativeIds: [{ kind: "android-emulator", ...locator }],
    preserved: {
      priorAVDs: before.split("\n").length,
      sdkImages: [...imagesBefore.keys()].sort(),
    },
    checks: {
      boot: true,
      explicitADBEndpoint: true,
      sameExecutionReuse: true,
      resume: true,
      cancel: true,
      proceed: true,
      selectedAbsent: true,
      sdkImagesPreserved: true,
      localRecordRemovedLast: true,
    },
  };
}

let fixture;
let configuration;
let composeRecovery;
try {
  configuration = options(process.argv.slice(2));
  if (!configuration) {
    console.log(`Explicit disposable native resource smoke (never run by default tests).
Docker: rtk proxy node .ai/scripts/resources/smoke.mjs --docker --fixture-id UUID
Docker worktree-local network: rtk proxy node .ai/scripts/resources/smoke.mjs --docker --network-only --fixture-id UUID
Docker port isolation: rtk proxy node .ai/scripts/resources/smoke.mjs --docker --ports-only --fixture-id UUID
Docker interrupted startup: rtk proxy node .ai/scripts/resources/smoke.mjs --docker --recovery-only --fixture-id UUID
iOS: rtk proxy node .ai/scripts/resources/smoke.mjs --ios --fixture-id UUID --device-type <installed-device-type> --runtime <installed-iOS-runtime>
Android: rtk proxy node .ai/scripts/resources/smoke.mjs --android --fixture-id UUID --device-profile '<installed-device-profile>' --system-image '<installed-system-image>'
Requires explicit execution approval. Creates only dedicated fixtures; never prunes.
Evidence is retained in a temporary canonical workspace, including on failure.`);
  } else {
    if (process.env.TASK_RESOURCES_CONTEXT !== undefined)
      throw new Error(
        "Run this standalone harness without an enclosing task resource context",
      );
    fixture = await workspaceFixture(
      configuration["--fixture-id"],
      (workspace) => {
        fixture = { workspace };
      },
      {
        localWorktree:
          configuration.provider === "android" || configuration.networkOnly,
      },
    );
    const result =
      configuration.provider === "docker"
        ? configuration.networkOnly
          ? await dockerNetworkSmoke(fixture)
          : configuration.recoveryOnly
            ? await dockerRecoverySmoke(fixture)
            : configuration.portsOnly
              ? await dockerPortSmoke(fixture)
              : await dockerSmoke(fixture, configuration["--fixture-id"])
        : configuration.provider === "ios"
          ? await iosSmoke(fixture, configuration)
          : await androidSmoke(fixture, configuration);
    if (
      configuration.provider === "docker" &&
      !configuration.portsOnly &&
      !configuration.networkOnly &&
      !configuration.recoveryOnly
    ) {
      composeRecovery = { fixtureId: randomUUID(), evidence: null };
      const composeFixture = await workspaceFixture(
        composeRecovery.fixtureId,
        (workspace) => {
          composeRecovery.evidence = workspace;
        },
      );
      result.compose = {
        ...composeRecovery,
        ...(await dockerPortSmoke(composeFixture)),
      };
    }
    assert.equal((await readAllManifests(fixture.workspace)).length, 2);
    await assert.rejects(
      stat(path.join(fixture.worktreeRoot, ".ai/artifacts")),
      { code: "ENOENT" },
    );
    assert.ok(await stat(fixture.app));
    if (fixture.localWorktree)
      await assert.rejects(stat(fixture.worktreeRoot), { code: "ENOENT" });
    else assert.ok(await stat(path.join(fixture.worktreeRoot, "app")));
    const branches = await git(
      fixture.app,
      "branch",
      "--list",
      "smoke-source",
      "smoke-worktree",
    );
    assert.ok(branches.includes("smoke-source"));
    assert.ok(branches.includes("smoke-worktree"));
    const summary = {
      fixtureId: configuration["--fixture-id"],
      provider: configuration.provider,
      evidence: fixture.workspace,
      contexts: {
        root: fixture.root.executionId,
        worktree: fixture.worktree.executionId,
        excluded: fixture.excluded.executionId,
      },
      ...result,
    };
    await writeFile(
      path.join(fixture.workspace, "smoke-result.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
      { flag: "wx", mode: 0o600 },
    );
    console.log(JSON.stringify(summary));
  }
} catch (error) {
  // Do not remove resources or erase pending evidence after an unexpected failure.
  console.error(
    JSON.stringify({
      fixtureId: configuration?.["--fixture-id"] ?? null,
      provider: configuration?.provider ?? null,
      evidence: fixture?.workspace ?? null,
      ...(composeRecovery ? { compose: composeRecovery } : {}),
      failed: true,
      reason:
        error instanceof assert.AssertionError
          ? "Smoke invariant failed; inspect retained fixture evidence"
          : error.message,
      cleanup:
        "No automatic failure cleanup; retain exact-ID ownership evidence",
    }),
  );
  process.exitCode = 1;
}
