import { execFile } from "node:child_process";
import { get } from "node:http";
import { promisify } from "node:util";

const execute = promisify(execFile);
async function executeWithInput(file, args, { input, ...options }) {
  const pending = execute(file, args, options);
  let inputError;
  if (input !== undefined) {
    pending.child.stdin.on("error", (error) => {
      inputError = error;
    });
    pending.child.stdin.end(input);
  }
  const result = await pending;
  if (inputError) throw inputError;
  return result;
}
// The CLI volume listing can omit Engine warnings even on a successful exit.
async function readVolumeInventory(socketPath, filters) {
  const values = new Map();
  for (const filter of filters) {
    const separator = filter.indexOf("=");
    if (separator < 1) throw new Error();
    const key = filter.slice(0, separator);
    if (!values.has(key)) values.set(key, []);
    values.get(key).push(filter.slice(separator + 1));
  }
  const query = new URLSearchParams();
  if (values.size)
    query.set("filters", JSON.stringify(Object.fromEntries(values)));
  const response = await new Promise((resolve, reject) => {
    get(
      {
        socketPath,
        path: values.size ? `/volumes?${query}` : "/volumes",
        agent: false,
        signal: AbortSignal.timeout(120_000),
      },
      resolve,
    ).once("error", reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error();
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) throw new Error();
    chunks.push(chunk);
  }
  if (!response.complete) throw new Error();
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks, bytes),
    ),
  );
}

const ownerKeys = ["ai.task", "ai.execution", "ai.resource", "ai.workspace"];

function completeMounts(mounts) {
  return (
    Array.isArray(mounts) &&
    mounts.every(
      (mount) =>
        typeof mount?.Type === "string" &&
        (mount.Type !== "volume" || typeof mount.Name === "string"),
    )
  );
}

function containerNetworkEntries(networks) {
  if (networks === null) return [];
  if (typeof networks !== "object" || Array.isArray(networks))
    throw new Error("Docker container network evidence is incomplete");
  const entries = Object.entries(networks);
  if (entries.some(([, network]) => typeof network?.NetworkID !== "string"))
    throw new Error("Docker container network evidence is incomplete");
  return entries;
}

function usesNetwork(container, network) {
  const mode = container.networkMode;
  if (typeof mode !== "string" || !mode)
    throw new Error("Docker container network configuration is incomplete");
  const endpoints = containerNetworkEntries(container.networks);
  // Docker accepts unique ID prefixes and can store them as keys for
  // configured endpoints before an endpoint has a native ID.
  const matches = (reference) =>
    reference !== "" &&
    (reference === network.name || network.id.startsWith(reference));
  return (
    matches(mode) ||
    endpoints.some(([reference, endpoint]) =>
      matches(endpoint.NetworkID || reference),
    )
  );
}

export function ownershipLabels(context, manifest, entry) {
  return {
    "ai.task": manifest.taskId,
    "ai.execution": entry.executionId,
    "ai.resource": entry.id,
    "ai.workspace": context.workspace,
  };
}

export function owns(labels, expected) {
  return ownerKeys.every((key) => labels?.[key] === expected[key]);
}

export function requireLoopbackPublications(container) {
  const ports = container.ports;
  if (ports == null) return;
  if (typeof ports !== "object" || Array.isArray(ports))
    throw new Error("Container port publications are unverified");
  for (const bindings of Object.values(ports)) {
    if (bindings === null) continue;
    if (
      !Array.isArray(bindings) ||
      bindings.some(
        (binding) =>
          !binding ||
          !["127.0.0.1", "::1"].includes(binding.HostIp) ||
          !/^[1-9][0-9]{0,4}$/.test(binding.HostPort) ||
          Number(binding.HostPort) > 65535,
      )
    )
      throw new Error("Tracked container ports must bind only to loopback");
  }
}

// Invoke Docker directly: tracking proxies can persist credential-bearing argv.
// Never include stdout/stderr in errors; those may contain private configuration.
export class DockerProvider {
  constructor({
    run = executeWithInput,
    readVolumes = readVolumeInventory,
    environment,
  } = {}) {
    this.run = run;
    this.readVolumes = readVolumes;
    this.environment = environment;
  }

  async command(args, endpoint, { timeoutMs = 120_000, input } = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000)
      throw new Error("Docker command timeout is outside the supported bound");
    if (
      input !== undefined &&
      (typeof input !== "string" || Buffer.byteLength(input) > 8 * 1024 * 1024)
    )
      throw new Error("Docker command input is outside the supported bound");
    try {
      const result = await this.run(
        "docker",
        [...(endpoint ? ["--host", endpoint] : []), ...args],
        {
          env: this.environment ?? process.env,
          encoding: "utf8",
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
          ...(input !== undefined ? { input } : {}),
        },
      );
      return result.stdout.trim();
    } catch {
      throw new Error(
        `Docker ${args[0]} operation failed; resource state is unverified`,
      );
    }
  }

  async identity() {
    const endpoint =
      (this.environment ?? process.env).DOCKER_HOST ||
      (await this.command([
        "context",
        "inspect",
        "--format",
        "{{.Endpoints.docker.Host}}",
      ]));
    if (!/^unix:\/\/\//.test(endpoint) || /[\r\n\0]/.test(endpoint)) {
      throw new Error(
        "Task resources require a local Unix-socket Docker endpoint",
      );
    }
    const daemonId = await this.command(
      ["info", "--format", "{{.ID}}"],
      endpoint,
    );
    if (!daemonId || /\s/.test(daemonId))
      throw new Error("Unverified Docker daemon identity");
    return { type: "docker", endpoint, daemonId };
  }

  async verifyIdentity(provider) {
    const current = await this.identity();
    if (
      current.endpoint !== provider.endpoint ||
      current.daemonId !== provider.daemonId
    ) {
      throw new Error(
        "Docker endpoint or daemon identity changed; stop and inspect the original provider",
      );
    }
  }

  async listVolumes(provider, filters) {
    try {
      if (!/^unix:\/\/\/[^\r\n\0]+$/.test(provider.endpoint)) throw new Error();
      const { Volumes, Warnings } = await this.readVolumes(
        provider.endpoint.slice("unix://".length),
        filters,
      );
      if (
        (Warnings !== null &&
          (!Array.isArray(Warnings) || Warnings.length !== 0)) ||
        (Volumes !== null && !Array.isArray(Volumes))
      )
        throw new Error();
      const names = (Volumes ?? []).map((volume) => volume?.Name);
      if (
        names.some(
          (name) =>
            typeof name !== "string" ||
            !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name),
        )
      )
        throw new Error();
      return [...new Set(names)];
    } catch {
      throw new Error(
        "Docker volume inventory is incomplete; resource state is unverified",
      );
    }
  }

  async list(kind, provider, filters = []) {
    if (kind === "volume") return this.listVolumes(provider, filters);
    const args =
      kind === "container"
        ? ["container", "ls", "--all", "--no-trunc", "--format", "{{.ID}}"]
        : kind === "image"
          ? ["image", "ls", "--all", "--no-trunc", "--quiet"]
          : ["network", "ls", "--no-trunc", "--format", "{{.ID}}"];
    for (const filter of filters) args.push("--filter", filter);
    const output = await this.command(args, provider.endpoint);
    const ids = output ? output.split("\n") : [];
    const exactId =
      kind === "image"
        ? /^sha256:[a-f0-9]{64}$/
        : kind === "network"
          ? // Complete lists can also contain Swarm networks we do not own.
            /^(?:[a-f0-9]{64}|[a-z0-9]{25})$/
          : /^[a-f0-9]{64}$/;
    if (ids.some((id) => !exactId.test(id)))
      throw new Error(
        `Docker ${kind} inventory is incomplete; resource state is unverified`,
      );
    // Image listings can repeat the same ID for different tags.
    return [...new Set(ids)];
  }

  // A pass is scoped to one read-only inspection. Mutations must obtain their
  // own fresh evidence, including another daemon identity check.
  inventoryPass() {
    const providers = new Map();
    return {
      forProvider: async (provider) => {
        const key = JSON.stringify([provider.endpoint, provider.daemonId]);
        if (!providers.has(key)) {
          await this.verifyIdentity(provider);
          const lists = new Map();
          let attachments;
          const snapshot = {
            ids: async (kind) => {
              if (!lists.has(kind))
                lists.set(
                  kind,
                  this.list(kind, provider).then((ids) => new Set(ids)),
                );
              return lists.get(kind);
            },
            containers: () =>
              (attachments ??= this.containers(provider, snapshot)),
          };
          providers.set(key, { provider, snapshot });
        }
        return providers.get(key).snapshot;
      },
      verifyIdentities: async () => {
        for (const { provider } of providers.values())
          await this.verifyIdentity(provider);
      },
    };
  }

  async inspect(kind, id, provider, snapshot) {
    // A successful complete listing distinguishes absence from an inspect
    // failure. A listed object with an incomplete inspect must fail closed.
    if (snapshot) {
      if (!(await snapshot.ids(kind)).has(id)) return null;
    } else {
      await this.verifyIdentity(provider);
      if (!(await this.list(kind, provider)).includes(id)) return null;
    }
    const templates = {
      container:
        '{"id":{{json .Id}},"created":{{json .Created}},"labels":{{json (index .Config "Labels")}},"mounts":{{json .Mounts}},"declaredVolumes":{{json (index .Config "Volumes")}},"binds":{{json (index .HostConfig "Binds")}},"requestedMounts":{{json (index .HostConfig "Mounts")}},"image":{{json .Image}},"running":{{json .State.Running}},"networkMode":{{json (index .HostConfig "NetworkMode")}},"networks":{{json (index .NetworkSettings "Networks")}},"ports":{{json (index .NetworkSettings "Ports")}}}',
      volume:
        '{"name":{{json .Name}},"created":{{json .CreatedAt}},"labels":{{json (index . "Labels")}}}',
      network:
        '{"id":{{json .Id}},"name":{{json .Name}},"created":{{json .Created}},"labels":{{json (index . "Labels")}},"containers":{{json (index . "Containers")}},"driver":{{json .Driver}},"options":{{json (index . "Options")}}}',
      image:
        '{"id":{{json .Id}},"labels":{{json (index .Config "Labels")}},"tags":{{json .RepoTags}}}',
    };
    try {
      const actual = JSON.parse(
        await this.command(
          [kind, "inspect", "--format", templates[kind], id],
          provider.endpoint,
        ),
      );
      if ((kind === "volume" ? actual?.name : actual?.id) !== id)
        throw new Error();
      return actual;
    } catch {
      throw new Error(
        `Cannot inspect recorded Docker ${kind}; no absence or ownership conclusion is safe`,
      );
    }
  }

  async discover(entry) {
    await this.verifyIdentity(entry.provider);
    return this.list(entry.kind, entry.provider, [
      `label=ai.resource=${entry.id}`,
    ]);
  }

  async containers(provider, snapshot) {
    if (!snapshot) await this.verifyIdentity(provider);
    const ids = snapshot
      ? [...(await snapshot.ids("container"))]
      : await this.list("container", provider);
    const expected = new Set(ids);
    if (!ids.length) return [];
    const template =
      '{"id":{{json .Id}},"labels":{{json (index .Config "Labels")}},"mounts":{{json .Mounts}},"image":{{json .Image}},"networkMode":{{json (index .HostConfig "NetworkMode")}},"networks":{{json (index .NetworkSettings "Networks")}}}';
    try {
      const result = (
        await this.command(
          ["container", "inspect", "--format", template, ...ids],
          provider.endpoint,
        )
      )
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      if (
        result.length !== ids.length ||
        new Set(result.map((item) => item.id)).size !== ids.length ||
        result.some(
          (item) =>
            !expected.has(item.id) ||
            !completeMounts(item.mounts) ||
            typeof item.image !== "string",
        )
      )
        throw new Error();
      return result;
    } catch {
      throw new Error(
        "Container attachment inventory is incomplete; resource use is unverified",
      );
    }
  }

  async verify(entry, expected, selectedContainerIds = new Set(), snapshot) {
    const locator = entry.locator;
    const identity = entry.kind === "volume" ? locator.name : locator.id;
    const actual = await this.inspect(
      entry.kind,
      identity,
      entry.provider,
      snapshot,
    );
    if (!actual) return { state: "absent" };
    const parentVolume = entry.kind === "volume" && locator.containerId;
    if (!owns(actual.labels, expected)) {
      throw new Error(`Ownership mismatch for recorded ${entry.kind}`);
    }
    if (locator.created && locator.created !== actual.created) {
      throw new Error(
        `Recorded ${entry.kind} was replaced; refuse name-based deletion`,
      );
    }
    const containers =
      entry.kind === "volume" ||
      entry.kind === "image" ||
      entry.kind === "network"
        ? await (snapshot?.containers() ?? this.containers(entry.provider))
        : [];
    let attachments = [];
    if (entry.kind === "volume") {
      if (parentVolume) {
        const parent = await this.inspect(
          "container",
          locator.containerId,
          entry.provider,
          snapshot,
        );
        if (
          parent &&
          (!owns(parent.labels, {
            ...expected,
            "ai.resource": parent.labels?.["ai.resource"],
          }) ||
            !parent.mounts.some(
              (mount) => mount.Type === "volume" && mount.Name === locator.name,
            ))
        ) {
          throw new Error(
            "Anonymous volume's creating container no longer corroborates ownership",
          );
        }
      }
      attachments = containers
        .filter((container) =>
          container.mounts.some(
            (mount) => mount.Type === "volume" && mount.Name === locator.name,
          ),
        )
        .map((container) => container.id);
      if (attachments.some((id) => !selectedContainerIds.has(id)))
        throw new Error("Recorded volume is attached to another container");
    }
    if (entry.kind === "network") {
      if (
        typeof actual.name !== "string" ||
        !actual.name ||
        (actual.containers !== null &&
          (typeof actual.containers !== "object" ||
            Array.isArray(actual.containers)))
      )
        throw new Error("Docker network attachment inventory is incomplete");
      // Stopped containers can retain configuration after their live endpoint
      // disappears from network inspect.
      attachments = [
        ...new Set([
          ...Object.keys(actual.containers ?? {}),
          ...containers
            .filter((container) => usesNetwork(container, actual))
            .map(({ id }) => id),
        ]),
      ];
      if (attachments.some((id) => !selectedContainerIds.has(id)))
        throw new Error("Recorded network is used by another container");
    }
    if (entry.kind === "image") {
      if (
        actual.tags !== null &&
        (!Array.isArray(actual.tags) ||
          actual.tags.some((tag) => typeof tag !== "string"))
      )
        throw new Error("Docker image tag inventory is incomplete");
      attachments = containers
        .filter((container) => container.image === locator.id)
        .map((container) => container.id);
      const shared =
        (actual.tags ?? []).some((tag) => !locator.tags.includes(tag)) ||
        attachments.some((id) => !selectedContainerIds.has(id));
      if (shared)
        return {
          state: "preserved",
          reason: "Image has a non-task tag or another container reference",
        };
    }
    if (entry.kind === "container") {
      if (snapshot && typeof actual.running !== "boolean")
        throw new Error("Docker container running evidence is incomplete");
      if (snapshot && !completeMounts(actual.mounts))
        throw new Error("Docker container mount inventory is incomplete");
      return {
        state: "present",
        running: actual.running ?? false,
        ...(snapshot && {
          volumes: [
            ...new Set(
              actual.mounts
                .filter((mount) => mount.Type === "volume")
                .map((mount) => mount.Name),
            ),
          ].sort(),
          networks: containerNetworkEntries(actual.networks)
            .map(([, network]) => network.NetworkID)
            .sort(),
        }),
      };
    }
    return {
      state: "present",
      ...(snapshot && { attachments: attachments.sort() }),
    };
  }

  async remove(entry) {
    await this.verifyIdentity(entry.provider);
    const id = entry.kind === "volume" ? entry.locator.name : entry.locator.id;
    // -v is deliberately omitted: every volume has its own checked inventory
    // entry. Image removal is never forced, and bind mounts are never traversed.
    const args =
      entry.kind === "container"
        ? ["container", "rm", "--force", id]
        : [entry.kind, "rm", id];
    await this.command(args, entry.provider.endpoint);
  }
}
