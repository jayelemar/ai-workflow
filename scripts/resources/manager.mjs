import { randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  AndroidConfigurationSchema,
  ContextSchema,
  ResourceMetadataSchema,
} from "./schema.mjs";
import {
  artifactPath,
  initExecution,
  readManifest,
  readAllManifests,
  resourceStoreLocation,
  updateManifest,
  withExecutionResourceLock,
  withSelectionResourceLocks,
  writeManifestUnlocked,
} from "./store.mjs";
import { DockerProvider, ownershipLabels, owns } from "./docker.mjs";
import { IOSProvider } from "./ios.mjs";
import {
  AndroidProvider,
  localADB,
  verifyAndroidAvailability,
  verifyAndroidShutdown,
} from "./android.mjs";
import { androidName } from "./naming.mjs";

function sameProvider(left, right) {
  return (
    left.type === right.type &&
    (left.type === "docker"
      ? left.endpoint === right.endpoint && left.daemonId === right.daemonId
      : left.type === "ios"
        ? left.deviceSet === right.deviceSet
        : left.sdkRoot === right.sdkRoot)
  );
}

function androidArtifact(store) {
  return path.dirname(artifactPath(store.root, store.plan));
}

function providerArtifact(entry, store) {
  return entry.provider.type === "android" ? androidArtifact(store) : undefined;
}

function nativeEvidence(resource) {
  const { taskId, plan, entry, ...status } = resource;
  // Simulator data size is displayed as an estimate. All other provider
  // evidence participates in the comparison by default.
  if (entry.kind === "ios-simulator") delete status.dataBytes;
  return status;
}

function nativeChange(before, after) {
  if (before.state === "preserved" || after.state === "preserved")
    return "sharing or use changed";
  if (before.state !== after.state) return "native presence changed";
  if (before.running !== after.running || before.booted !== after.booted)
    return "running state changed";
  for (const field of ["attachments", "volumes", "networks"]) {
    if (!isDeepStrictEqual(before[field], after[field]))
      return "native attachments changed";
  }
  return "native identity or use evidence changed";
}

function recordChange(preview, current) {
  if (
    preview.workspace !== current.workspace ||
    !isDeepStrictEqual(preview.plans, current.plans)
  )
    return "selected plan scope changed";
  if (!isDeepStrictEqual(preview.stores, current.stores))
    return "selected record location or worktree identity changed";

  const previousManifests = new Map(
    preview.manifests.map((manifest) => [manifest.plan, manifest]),
  );
  if (previousManifests.size !== current.manifests.length)
    return "a selected resource record was added or removed";
  for (const manifest of current.manifests) {
    const plan = path.basename(manifest.plan);
    const before = previousManifests.get(manifest.plan);
    if (!before) return `${plan}: resource record changed`;
    if (isDeepStrictEqual(before, manifest)) continue;
    const previousEntries = new Map(
      before.resources.map((entry) => [entry.id, entry]),
    );
    for (const entry of manifest.resources) {
      const previous = previousEntries.get(entry.id);
      if (!previous) return `${plan}: new resource allocation recorded`;
      if (!sameProvider(previous.provider, entry.provider))
        return `${plan}: recorded provider identity changed`;
      if (!isDeepStrictEqual(previous.ownership, entry.ownership))
        return `${plan}: resource ownership changed`;
    }
    if (!isDeepStrictEqual(before.executions, manifest.executions))
      return `${plan}: execution records changed`;
    return `${plan}: resource manifest changed`;
  }

  return null;
}

function confirmationChange(preview, current) {
  const records = recordChange(preview, current);
  if (records) return records;
  const resourceKey = (resource) => `${resource.plan}:${resource.entry.id}`;
  const previousResources = new Map(
    preview.resources.map((resource) => [resourceKey(resource), resource]),
  );
  for (const resource of current.resources) {
    const previous = previousResources.get(resourceKey(resource));
    if (!previous) return "selected resource evidence was added";
    const before = nativeEvidence(previous);
    const after = nativeEvidence(resource);
    if (!isDeepStrictEqual(before, after))
      return `${path.basename(resource.plan)}: ${resource.entry.kind} ${nativeChange(before, after)}`;
    if (
      !isDeepStrictEqual(previous.entry, resource.entry) ||
      previous.plan !== resource.plan ||
      previous.taskId !== resource.taskId
    )
      return "selected resource ownership evidence changed";
  }
  if (preview.resources.length !== current.resources.length)
    return "selected resource evidence was removed";
  return null;
}

export function environmentContext(environment = process.env) {
  const raw = environment.TASK_RESOURCES_CONTEXT;
  if (raw === undefined) return null;
  try {
    if (raw.length > 8192) throw new Error();
    return ContextSchema.parse(JSON.parse(raw));
  } catch {
    throw new Error(
      "Invalid task resource context; no resource operation is authorized",
    );
  }
}

export class ResourceManager {
  constructor({
    docker = new DockerProvider(),
    ios = new IOSProvider(),
    android = new AndroidProvider(),
  } = {}) {
    this.docker = docker;
    this.ios = ios;
    this.android = android;
  }

  provider(entry) {
    return this[entry.provider.type];
  }

  async context(context) {
    const parsed = ContextSchema.parse(context);
    const manifest = await readManifest(parsed);
    if (!manifest) throw new Error("Expected task resource record is missing");
    const execution = manifest.executions.find(
      (item) => item.id === parsed.executionId,
    );
    if (!execution?.active)
      throw new Error(
        "Execution is missing or released; initialize or resume before provisioning",
      );
    return { manifest, execution };
  }

  async resumeExecution(input) {
    if (!input.resume)
      throw new Error("Explicit execution UUID is required for resume");
    return initExecution({
      ...input,
      verifyResume: (context) => this.verifyResume(context),
    });
  }

  async verifyResume(context) {
    // initExecution holds the record's lock through verification and activation.
    const manifest = await readManifest(context);
    if (!manifest) throw new Error("Expected task resource record is missing");
    const resources = manifest.resources.filter(
      (entry) => entry.executionId === context.executionId,
    );
    const store = await resourceStoreLocation(context.workspace, context.plan);
    const containers = new Set(
      resources
        .filter(
          (entry) =>
            entry.kind === "container" &&
            entry.locator &&
            entry.state !== "removed",
        )
        .map((entry) => entry.locator.id),
    );
    for (const entry of resources) {
      if (entry.provider.type === "docker")
        await this.docker.verifyIdentity(entry.provider);
      else if (entry.provider.type === "android")
        await this.android.verifyIdentity(entry.provider);
      else if (!sameProvider(entry.provider, await this.ios.identity()))
        throw new Error(
          "Simulator device set changed; inspect the original provider",
        );
      // Resume permits explicit recovery, but never guesses or resolves an
      // interrupted allocation. Reconcile remains a separate operation.
      if (entry.state === "pending" || !entry.locator) continue;
      const status =
        entry.provider.type === "docker"
          ? await this.docker.verify(
              entry,
              ownershipLabels(context, manifest, entry),
              containers,
            )
          : await this.provider(entry).verify(
              entry,
              context,
              providerArtifact(entry, store),
            );
      if (entry.provider.type === "android") verifyAndroidAvailability(status);
      if (status.state === "preserved")
        throw new Error(
          "Recorded resource is not available exclusively to this execution",
        );
      if (entry.state === "removed" && status.state !== "absent")
        throw new Error(
          "A removed resource reappeared; inspect replacement identity",
        );
    }
  }

  async reserve(context, kind, provider, dependencies = [], options = {}) {
    const metadata = ResourceMetadataSchema.parse(options);
    if (metadata.expectedTags && kind !== "image")
      throw new Error("Expected image tags are only valid for image resources");
    if (metadata.compose && provider.type !== "docker")
      throw new Error("Compose provenance is only valid for Docker resources");
    await this.context(context);
    return updateManifest(context, (manifest) => {
      const entry = this.reserveEntry(
        context,
        manifest,
        kind,
        provider,
        dependencies,
        metadata,
      );
      return { entry, labels: ownershipLabels(context, manifest, entry) };
    });
  }

  reserveEntry(
    context,
    manifest,
    kind,
    provider,
    dependencies = [],
    metadata = {},
  ) {
    if (
      !manifest.executions.find(
        (execution) => execution.id === context.executionId,
      )?.active
    )
      throw new Error("Execution was released");
    if (
      manifest.resources.some(
        (entry) =>
          entry.executionId === context.executionId &&
          entry.provider.type === provider.type &&
          !sameProvider(entry.provider, provider),
      )
    )
      throw new Error(
        "Execution provider identity changed; start a new execution for a different provider",
      );
    const id = randomUUID();
    const entry = {
      id,
      executionId: context.executionId,
      kind,
      state: "pending",
      disposable: true,
      createdAt: new Date().toISOString(),
      provider,
      locator: null,
      ...metadata,
      dependencies,
      ownership: {
        taskId: manifest.taskId,
        executionId: context.executionId,
        entryId: id,
      },
    };
    manifest.resources.push(entry);
    return entry;
  }

  async captureDocker(context, entryId, identity, { tags } = {}) {
    const { manifest } = await this.context(context);
    const entry = manifest.resources.find((item) => item.id === entryId);
    if (
      !entry ||
      entry.executionId !== context.executionId ||
      entry.provider.type !== "docker" ||
      entry.state !== "pending"
    )
      throw new Error(
        "No matching pending Docker allocation for this execution",
      );
    let expectedTags;
    if (entry.kind === "image") {
      const explicitTags =
        tags === undefined
          ? undefined
          : ResourceMetadataSchema.parse({ expectedTags: tags }).expectedTags;
      expectedTags = entry.expectedTags ?? explicitTags;
      if (!expectedTags)
        throw new Error(
          "Pending image has no known expected image tags; preserve its creation evidence",
        );
      if (
        entry.expectedTags &&
        explicitTags &&
        JSON.stringify([...entry.expectedTags].sort()) !==
          JSON.stringify([...explicitTags].sort())
      )
        throw new Error("Capture tags do not match the reserved image tags");
    }
    const actual = await this.docker.inspect(
      entry.kind,
      identity,
      entry.provider,
    );
    if (
      !actual ||
      !owns(actual.labels, ownershipLabels(context, manifest, entry))
    )
      throw new Error(
        "Creation did not produce the reserved, labelled resource",
      );
    if (entry.kind === "container") {
      const networks = manifest.resources.filter(
        (resource) =>
          resource.kind === "network" &&
          entry.dependencies.includes(resource.id),
      );
      if (networks.length) {
        const expected = new Set(
          networks
            .map((resource) => resource.locator?.id)
            .filter((id) => typeof id === "string"),
        );
        const attached = Object.values(actual.networks ?? {}).map(
          (network) => network.NetworkID,
        );
        const initialized =
          attached.length > 0 && attached.every((id) => expected.has(id));
        // Docker may not initialize endpoint IDs until start. A stopped owned
        // container is still recoverable when its configured network is exact.
        const configuredBeforeStart =
          actual.running === false &&
          typeof actual.networkMode === "string" &&
          expected.has(actual.networkMode) &&
          attached.every((id) => id === "" || expected.has(id));
        if (!initialized && !configuredBeforeStart)
          throw new Error(
            "Created container is not isolated on its recorded private network",
          );
      }
    }
    const locator =
      entry.kind === "volume"
        ? { name: actual.name, created: actual.created, containerId: null }
        : entry.kind === "image"
          ? { id: actual.id, tags: expectedTags }
          : { id: actual.id, created: actual.created };
    await updateManifest(context, (draft) => {
      const target = draft.resources.find((item) => item.id === entryId);
      if (target.state !== "pending")
        throw new Error("Allocation changed during capture");
      // An interrupted capture may already have durable native identity.
      // Labels alone cannot authorize replacing that original resource.
      if (
        target.locator &&
        ((entry.kind === "volume"
          ? target.locator.name !== locator.name
          : target.locator.id !== locator.id) ||
          (entry.kind !== "image" &&
            target.locator.created !== locator.created))
      )
        throw new Error(
          "Allocation creation identity changed; preserve its original evidence",
        );
      target.locator = locator;
      target.state = entry.kind === "container" ? "pending" : "present";
    });
    if (entry.kind === "container") {
      await this.captureVolumes(context, entry, actual);
      await updateManifest(context, (draft) => {
        const target = draft.resources.find((item) => item.id === entryId);
        if (target.state !== "pending" || target.locator?.id !== actual.id)
          throw new Error(
            "Container capture changed before its volumes were complete",
          );
        target.state = "present";
      });
    }
    return actual;
  }

  async captureVolumes(context, parent, actual) {
    for (const mount of actual.mounts ?? []) {
      if (mount.Type !== "volume") continue;
      const current = await readManifest(context);
      const volume = await this.docker.inspect(
        "volume",
        mount.Name,
        parent.provider,
      );
      if (!volume)
        throw new Error("Container volume disappeared before registration");
      const recorded = current.resources.find(
        (entry) =>
          entry.kind === "volume" &&
          entry.executionId === parent.executionId &&
          entry.provider.endpoint === parent.provider.endpoint &&
          entry.provider.daemonId === parent.provider.daemonId &&
          entry.state !== "removed" &&
          (entry.locator?.name === mount.Name ||
            (entry.state === "pending" &&
              entry.id === volume.labels?.["ai.resource"])),
      );
      if (
        !recorded ||
        !owns(volume.labels, ownershipLabels(context, current, recorded))
      )
        throw new Error(
          "Container mounted a volume without recorded native ownership; preserve it",
        );
      if (recorded.state === "pending")
        await this.captureDocker(context, recorded.id, mount.Name);
      else if (
        recorded.locator.name !== volume.name ||
        recorded.locator.created !== volume.created
      )
        throw new Error("Mounted volume creation identity changed");
    }
  }

  async createSimulator(context, configuration) {
    const { manifest } = await this.context(context);
    for (const resource of manifest.resources) {
      if (
        resource.executionId !== context.executionId ||
        resource.kind !== "ios-simulator" ||
        resource.state !== "present" ||
        resource.locator.deviceType !== configuration.deviceType ||
        resource.locator.runtime !== configuration.runtime
      )
        continue;
      try {
        if (
          (await this.ios.verify(resource, { workspace: context.workspace }))
            .state === "present"
        )
          return resource.locator;
      } catch (error) {
        if (error.code !== "DEVICE_BUSY") throw error;
      }
    }
    const provider = await this.ios.identity();
    const { entry } = await this.reserve(context, "ios-simulator", provider);
    const locator = await this.ios.create(
      configuration,
      provider,
      {
        ...entry.ownership,
        workspace: context.workspace,
      },
      manifest,
    );
    await updateManifest(context, (manifest) => {
      const resource = manifest.resources.find((item) => item.id === entry.id);
      resource.locator = locator;
      resource.state = "present";
    });
    return locator;
  }

  async createAndroid(context, input, { additional = false } = {}) {
    const parsedContext = ContextSchema.parse(context);
    const configuration = AndroidConfigurationSchema.parse(input);
    return withExecutionResourceLock(parsedContext, async () => {
      const { manifest } = await this.context(parsedContext);
      const artifact = androidArtifact(
        await resourceStoreLocation(
          parsedContext.workspace,
          parsedContext.plan,
        ),
      );
      const devices = manifest.resources.filter(
        (entry) =>
          entry.state !== "removed" &&
          (entry.kind === "android-emulator" || entry.kind === "ios-simulator"),
      );
      const android = devices.filter(
        (entry) => entry.kind === "android-emulator",
      );
      if (
        android.some(
          (entry) =>
            entry.executionId === parsedContext.executionId &&
            entry.state === "pending",
        )
      )
        throw new Error(
          "Reconcile pending Android allocation before creating or reusing an emulator",
        );
      if (additional !== true) {
        let unavailable;
        for (const entry of android) {
          if (
            entry.executionId !== parsedContext.executionId ||
            entry.locator.deviceProfile !== configuration.deviceProfile ||
            entry.locator.systemImage !== configuration.systemImage
          )
            continue;
          try {
            const status = await this.android.verify(
              entry,
              parsedContext,
              artifact,
            );
            verifyAndroidAvailability(status);
            if (status.configured) {
              const serial = await this.android.boot(entry, parsedContext, {
                expectRunning: status.running,
                artifact,
              });
              return { ...entry.locator, serial, adb: localADB };
            }
          } catch (error) {
            if (
              error.code !== "DEVICE_BUSY" &&
              error.code !== "DEVICE_UNAVAILABLE"
            )
              throw error;
            unavailable ??= error;
          }
        }
        if (unavailable) throw unavailable;
        if (devices.length)
          throw new Error(
            "The task already has a recorded virtual device. Obtain approval before requesting --additional",
          );
      }
      const provider = await this.android.identity();
      await this.android.validateConfiguration(
        configuration,
        provider,
        parsedContext,
        artifact,
      );
      const entry = this.reserveEntry(
        parsedContext,
        manifest,
        "android-emulator",
        provider,
      );
      entry.locator = {
        name: androidName(manifest, configuration.deviceProfile, entry.id),
        ...configuration,
      };
      await writeManifestUnlocked(parsedContext, manifest);
      await this.android.create(entry, parsedContext, artifact);
      entry.state = "present";
      await writeManifestUnlocked(parsedContext, manifest);
      const serial = await this.android.boot(entry, parsedContext, {
        artifact,
      });
      return { ...entry.locator, serial, adb: localADB };
    });
  }

  async release(context) {
    await updateManifest(context, (manifest) => {
      const execution = manifest.executions.find(
        (item) => item.id === context.executionId,
      );
      if (!execution) throw new Error("Unknown execution");
      if (
        manifest.resources.some(
          (entry) =>
            entry.executionId === context.executionId &&
            entry.kind === "android-emulator" &&
            entry.state === "pending",
        )
      )
        throw new Error("Reconcile pending Android allocation before release");
      execution.active = false;
    });
  }

  async reconcile(context) {
    await withExecutionResourceLock(context, async () => {
      const manifest = await readManifest(context);
      if (!manifest)
        throw new Error("Expected task resource record is missing");
      const android = manifest.resources.filter(
        (entry) =>
          entry.executionId === context.executionId &&
          entry.kind === "android-emulator" &&
          entry.state === "pending",
      );
      if (!android.length) return;
      await this.context(context);
      const artifact = androidArtifact(
        await resourceStoreLocation(context.workspace, context.plan),
      );
      for (const entry of android)
        entry.state =
          (await this.android.verify(entry, context, artifact)).state ===
          "absent"
            ? "removed"
            : "present";
      await writeManifestUnlocked(context, manifest);
    });
    const manifest = await readManifest(context);
    if (!manifest) throw new Error("Expected task resource record is missing");
    for (const initial of manifest.resources) {
      const entry = (await readManifest(context)).resources.find(
        (item) => item.id === initial.id,
      );
      if (
        entry.executionId !== context.executionId ||
        entry.state !== "pending" ||
        entry.provider.type !== "docker"
      )
        continue;
      const ids = await this.docker.discover(entry);
      if (ids.length > 1)
        throw new Error(
          "Reserved Docker allocation has ambiguous provider matches",
        );
      if (ids.length === 1) await this.captureDocker(context, entry.id, ids[0]);
      else
        await updateManifest(context, (draft) => {
          draft.resources.find((item) => item.id === entry.id).state =
            "removed";
        });
    }
  }

  async inventory(workspace, plans) {
    if (
      !Array.isArray(plans) ||
      !plans.length ||
      new Set(plans).size !== plans.length
    )
      throw new Error("Select exact unique source plans");
    plans = [...plans].sort();
    const stores = await Promise.all(
      plans.map((plan) => resourceStoreLocation(workspace, plan)),
    );
    const all = await readAllManifests(workspace);
    const manifests = all.filter((manifest) => plans.includes(manifest.plan));
    const selected = new Set(
      manifests.flatMap((manifest) =>
        manifest.resources
          .filter(
            (entry) =>
              entry.kind === "container" &&
              entry.locator &&
              entry.state === "present",
          )
          .map((entry) => entry.locator.id),
      ),
    );
    const identity = (entry) =>
      JSON.stringify([
        entry.provider,
        entry.kind,
        entry.locator?.udid?.toLowerCase() ??
          entry.locator?.name ??
          entry.locator?.id,
      ]);
    const seen = new Map();
    for (const manifest of all)
      for (const entry of manifest.resources) {
        if (!entry.locator || entry.state === "removed") continue;
        const key = identity(entry);
        if (seen.has(key))
          throw new Error(
            "Resource appears in multiple task records; ownership is ambiguous",
          );
        seen.set(key, manifest.taskId);
      }
    for (const manifest of manifests) {
      if (manifest.executions.some((execution) => execution.active))
        throw new Error(
          `${path.basename(manifest.plan)}: Task execution is still active; release it after all agents/tests finish or exclude the plan`,
        );
      if (manifest.resources.some((entry) => entry.state === "pending"))
        throw new Error(
          `${path.basename(manifest.plan)}: Unresolved resource creation; reconcile its evidence before cleanup`,
        );
    }
    const resources = [];
    const dockerInventory = this.docker.inventoryPass();
    for (const manifest of manifests) {
      const store = stores.find(({ plan }) => plan === manifest.plan);
      for (const entry of manifest.resources) {
        if (entry.locator === null) continue;
        if (entry.kind === "volume" && entry.locator.containerId) {
          const parent = manifest.resources.find(
            (item) =>
              item.kind === "container" &&
              item.locator?.id === entry.locator.containerId,
          );
          if (!parent || !entry.dependencies.includes(parent.id))
            throw new Error(
              "Volume has no corroborating creating-container record",
            );
        }
        let status;
        try {
          status =
            entry.provider.type === "docker"
              ? await this.docker.verify(
                  entry,
                  ownershipLabels({ workspace }, manifest, entry),
                  selected,
                  await dockerInventory.forProvider(entry.provider),
                )
              : await this.provider(entry).verify(
                  entry,
                  { workspace, plan: manifest.plan },
                  providerArtifact(entry, store),
                );
          if (entry.provider.type === "android") verifyAndroidShutdown(status);
          if (entry.state === "removed" && status.state !== "absent")
            throw new Error(
              "A removed resource reappeared; inspect replacement identity",
            );
        } catch (cause) {
          const error = new Error(
            `${path.basename(manifest.plan)}: ${entry.kind}: ${cause.message}`,
            { cause },
          );
          if (cause.code) error.code = cause.code;
          throw error;
        }
        resources.push({
          taskId: manifest.taskId,
          plan: manifest.plan,
          entry,
          ...status,
        });
      }
    }
    await dockerInventory.verifyIdentities();
    return { workspace, plans, stores, manifests, resources };
  }

  // The caller holds the selected stores' locks through this check and subsequent
  // file removal. This read-only gate permits only the confirmed resource
  // cleanup's state transitions, never a new execution or allocation.
  async verifyFileCleanupUnlocked(preview, result) {
    const ids = preview.resources.map((resource) => resource.entry.id);
    if (
      !result ||
      result.cancelled !== false ||
      !Array.isArray(result.removed) ||
      !Array.isArray(result.preserved) ||
      result.preserved.length ||
      new Set(result.removed).size !== result.removed.length ||
      result.removed.length !== ids.length ||
      result.removed.some((id) => !ids.includes(id))
    )
      throw new Error(
        "Complete confirmed resource cleanup is required before file cleanup",
      );
    const expected = structuredClone(preview.manifests);
    const removed = new Set(result.removed);
    for (const manifest of expected)
      for (const entry of manifest.resources)
        if (removed.has(entry.id)) entry.state = "removed";
    const current = await this.inventory(preview.workspace, preview.plans);
    const change = recordChange({ ...preview, manifests: expected }, current);
    if (change)
      throw new Error(
        `Resource records changed after cleanup: ${change}. Preserve files and show a fresh preview`,
      );
    const present = current.resources.find(
      (resource) => resource.state !== "absent",
    );
    if (present)
      throw new Error(
        `${path.basename(present.plan)}: ${present.entry.kind} absence is unverified after cleanup. Preserve files`,
      );
    return current;
  }

  async cleanup(preview, confirmation) {
    if (confirmation === "CANCEL")
      return { cancelled: true, removed: [], preserved: [] };
    if (confirmation !== "PROCEED_CLEAN_UP")
      throw new Error("Exact PROCEED_CLEAN_UP or CANCEL is required");
    return withSelectionResourceLocks(
      preview.workspace,
      preview.plans,
      async () => {
        let current;
        try {
          current = await this.inventory(preview.workspace, preview.plans);
        } catch (cause) {
          const error = new Error(
            `Cannot reverify the confirmed resource inventory: ${cause.message}`,
            { cause },
          );
          if (cause.code) error.code = cause.code;
          throw error;
        }
        const change = confirmationChange(preview, current);
        if (change)
          throw new Error(
            `Resource inventory changed: ${change}. Show a fresh preview and require PROCEED_CLEAN_UP again`,
          );
        const removed = [];
        const historical = new Set();
        const preserved = current.resources.filter(
          (resource) => resource.state === "preserved",
        );
        const order = [
          "container",
          "volume",
          "network",
          "ios-simulator",
          "android-emulator",
          "image",
        ];
        try {
          for (const kind of order)
            for (const resource of current.resources.filter(
              (item) => item.entry.kind === kind,
            )) {
              if (resource.state === "preserved") continue;
              const entry = resource.entry;
              if (entry.state === "removed") {
                // Keep result order but defer final absence verification
                // until earlier native removals have finished.
                historical.add(entry.id);
                removed.push(entry.id);
                continue;
              }
              const manifest = current.manifests.find(
                (item) => item.taskId === resource.taskId,
              );
              const provider = this.provider(entry);
              const nativeContext = {
                workspace: current.workspace,
                plan: manifest.plan,
              };
              const artifact = providerArtifact(
                entry,
                current.stores.find(({ plan }) => plan === manifest.plan),
              );
              const status =
                entry.provider.type === "docker"
                  ? await provider.verify(
                      entry,
                      ownershipLabels(
                        { workspace: current.workspace },
                        manifest,
                        entry,
                      ),
                      // Selected containers have already been removed before
                      // checking any volume, network or image for deletion.
                      new Set(),
                      await provider
                        .inventoryPass()
                        .forProvider(entry.provider),
                    )
                  : await provider.verify(entry, nativeContext, artifact);
              if (entry.provider.type === "android")
                verifyAndroidShutdown(status);
              const expected = nativeEvidence(resource);
              // Earlier selected container removals should detach storage,
              // networks and images. The fresh verification requires this.
              if (expected.attachments) expected.attachments = [];
              const checked = nativeEvidence({ entry, ...status });
              if (!isDeepStrictEqual(expected, checked))
                throw new Error(
                  `${path.basename(manifest.plan)}: ${entry.kind} ${nativeChange(expected, checked)} during deletion. Show a fresh preview`,
                );
              if (status.state !== "absent")
                await provider.remove(entry, nativeContext, artifact);
              const after =
                entry.provider.type === "docker"
                  ? await this.docker.inspect(
                      entry.kind,
                      entry.kind === "volume"
                        ? entry.locator.name
                        : entry.locator.id,
                      entry.provider,
                    )
                  : (await provider.verify(entry, nativeContext, artifact))
                      .state !== "absent";
              if (after)
                throw new Error("Resource deletion postcondition failed");
              entry.state = "removed";
              await writeManifestUnlocked(
                {
                  workspace: current.workspace,
                  plan: manifest.plan,
                  executionId: entry.executionId,
                },
                manifest,
              );
              removed.push(entry.id);
            }
          if (historical.size) {
            const final = await this.inventory(
              current.workspace,
              current.plans,
            );
            const absent = new Set(
              final.resources
                .filter(
                  (resource) =>
                    resource.entry.state === "removed" &&
                    resource.state === "absent",
                )
                .map((resource) => resource.entry.id),
            );
            if ([...historical].some((id) => !absent.has(id)))
              throw new Error(
                "Historical resource absence is unverified after cleanup",
              );
          }
        } catch (cause) {
          const verified = removed.filter((id) => !historical.has(id));
          const error = new Error(
            `Resource cleanup stopped after ${verified.length} removals; keep plan and JSON evidence. ${cause.message}`,
          );
          error.removed = verified;
          throw error;
        }
        return { cancelled: false, removed, preserved };
      },
    );
  }
}
