import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const workflowRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

async function loadVerificationContext(probe) {
  // The launcher owns this helper. Outgoing health code runs later from the detached checkout.
  const helper = path.join(probe, "verification-context.mjs");
  const dependencies = path.join(probe, "node_modules");
  try {
    await copyFile(
      fileURLToPath(new URL("./verification-context.mjs", import.meta.url)),
      helper,
    );
    await symlink(path.join(workflowRoot, "node_modules"), dependencies, "dir");
    try {
      return await import(pathToFileURL(helper).href);
    } finally {
      await rm(dependencies);
    }
  } catch (error) {
    if (!["ERR_MODULE_NOT_FOUND", "ENOENT"].includes(error.code)) throw error;
    throw new Error(
      "Pre-push bootstrap files or dependencies are missing in the source .ai checkout. Restore missing source files, or prepare its dependencies and retry:\n" +
        "rtk proxy fnm exec --using=22.23.1 -- corepack pnpm@11.28.11 --ignore-workspace install --frozen-lockfile --ignore-scripts --prod=false",
    );
  }
}

const guidance = "scripts/maintenance/workflow-guidance.test.mjs";
const healthTests = "scripts/maintenance/health-check.test.mjs";
const hookTests = "scripts/maintenance/git-hooks.test.mjs";
const selectorTests = "scripts/maintenance/pre-push.test.mjs";
const setupTests = "scripts/setup/agents-override.test.mjs";
const contextTests = "scripts/maintenance/worktree-context.test.mjs";

// null means full regression; an empty array means no ref needs testing.
export function selectTests(paths) {
  if (paths === null) return null;
  if (!paths.length) return [];
  const selected = new Set([guidance]);
  for (const file of paths) {
    if (file.startsWith(".agents/skills/worktree-setup/")) {
      selected.add(contextTests);
    } else if (
      file === "scripts/setup/agents-override.mjs" ||
      file === "docs/codex-setup.md" ||
      file === "docs/codex-setup-recovery.md"
    ) {
      selected.add(setupTests);
    } else if (
      file === "scripts/maintenance/cleanup-storage.py" ||
      file.startsWith("scripts/maintenance/storage/") ||
      file.startsWith(".agents/skills/cleanup-storage/")
    ) {
      selected.add("scripts/maintenance/cleanup-storage.test.mjs");
    } else if (file === "scripts/maintenance/cleanup-local.mjs") {
      selected.add("scripts/maintenance/cleanup-local.test.mjs");
    } else if (
      [
        "scripts/maintenance/cleanup-codex-history.mjs",
        "scripts/maintenance/session-prune-unlink.py",
      ].includes(file)
    ) {
      selected.add("scripts/maintenance/cleanup-codex-history.test.mjs");
    } else if (file === "scripts/maintenance/health-check.mjs") {
      [healthTests, hookTests, selectorTests].forEach((test) =>
        selected.add(test),
      );
    } else if (
      file === "scripts/maintenance/pre-push.mjs" ||
      file === "scripts/maintenance/verification-context.mjs"
    ) {
      [selectorTests, hookTests, healthTests].forEach((test) =>
        selected.add(test),
      );
    } else if (/^scripts\/.+\.test\.(mjs|ts)$/.test(file)) {
      selected.add(file);
    } else if (file.startsWith(".husky/")) {
      [hookTests, healthTests, selectorTests].forEach((test) =>
        selected.add(test),
      );
    } else if (
      /^(?:AGENTS\.md|README\.md)$/.test(file) ||
      /^(?:docs|prompts|instructions)\/.+\.md$/.test(file) ||
      /^\.agents\/skills\/.+\.(?:md|yaml)$/.test(file)
    ) {
      // Static health and guidance tests cover ordinary prose and skill metadata.
    } else {
      return null;
    }
  }
  return [...selected].sort();
}

const execute = ({
  command,
  args,
  cwd,
  env,
  signal,
  input,
  encoding = "utf8",
}) =>
  new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: Boolean(signal),
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding(encoding);
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    if (input !== undefined) {
      child.stdin.on("error", (error) => {
        if (error.code !== "EPIPE") stderr += error.message;
      });
      child.stdin.end(input);
    }
    let escalation;
    const kill = (kind) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, kind);
      } catch (error) {
        if (error.code !== "ESRCH") stderr += error.message;
      }
    };
    const abort = () => {
      kill("SIGTERM");
      escalation = setTimeout(() => kill("SIGKILL"), 3000);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.on("error", (error) => {
      stderr += error.message;
    });
    child.once("close", (code) => {
      if (signal?.aborted) kill("SIGKILL");
      clearTimeout(escalation);
      signal?.removeEventListener("abort", abort);
      resolve({ exitCode: signal?.aborted ? 1 : (code ?? 1), stdout, stderr });
    });
  });

async function parseRefUpdates(updates, git, width) {
  if (!updates) return [];
  // Git writes the source expression verbatim, including embedded newlines.
  const oid = `[a-fA-F0-9]{${width}}`;
  const suffix = new RegExp(
    `^([^\\n]*) (${oid}) (refs/[^ \\r\\n]+) (${oid})\\r?$`,
  );
  const lines = updates.replace(/\n$/, "").split("\n");
  const endings = lines.flatMap((line, end) => {
    const match = suffix.exec(line);
    return match ? [{ end, match }] : [];
  });
  if (endings.at(-1)?.end !== lines.length - 1) {
    throw new Error("Malformed pre-push ref input");
  }
  // A line in an expression can resemble a complete record. Work backward
  // and retain enough information to detect a second valid interpretation.
  const complete = new Map([[lines.length, null]]);
  let invalid = "Malformed pre-push ref input";
  for (let first = endings.length - 1; first >= 0; first--) {
    const start = first === 0 ? 0 : endings[first - 1].end + 1;
    for (let candidate = first; candidate < endings.length; candidate++) {
      const {
        end,
        match: [, tail, local, remoteRef, remote],
      } = endings[candidate];
      if (!complete.has(end + 1)) continue;
      const localRef = [...lines.slice(start, end), tail].join("\n");
      invalid = "Malformed pre-push ref input";
      const deletion = localRef === "(delete)";
      if (!localRef || /^0+$/.test(local) !== deletion) continue;
      invalid = "Malformed pre-push remote ref";
      if ((await git(["check-ref-format", remoteRef])).exitCode !== 0) continue;
      if (!deletion) {
        invalid = "Malformed pre-push local ref";
        const resolved = await git([
          "rev-parse",
          "--verify",
          "--end-of-options",
          localRef,
        ]);
        if (
          resolved.exitCode !== 0 ||
          resolved.stdout.trim().toLowerCase() !== local.toLowerCase()
        )
          continue;
      }
      const next = complete.get(end + 1);
      if (complete.has(start) || next?.ambiguous) {
        complete.set(start, { ambiguous: true });
        break;
      }
      complete.set(start, { local, remote, next });
      // A plain ref and its validated trailing fields cannot open a multiline revision expression.
      if (
        start === end &&
        (deletion ||
          (localRef.startsWith("refs/") &&
            (await git(["check-ref-format", localRef])).exitCode === 0))
      )
        break;
    }
  }
  if (!complete.has(0)) throw new Error(invalid);
  if (complete.get(0)?.ambiguous) {
    throw new Error(
      "Ambiguous pre-push ref input. Push a named local ref instead of the multiline revision expression.",
    );
  }
  const refs = [];
  for (let record = complete.get(0); record; record = record.next) {
    refs.push({ local: record.local, remote: record.remote });
  }
  return refs;
}

export async function outgoingChecks(
  updates,
  git,
  width = 40,
  sourceGit = git,
) {
  const refs = await parseRefUpdates(updates, sourceGit, width);
  const checks = new Map();
  for (const { local, remote } of refs.length ? refs : [{ local: "HEAD" }]) {
    if (/^0+$/.test(local)) continue;
    const revision = await git(["rev-parse", "--verify", `${local}^{commit}`]);
    if (revision.exitCode !== 0)
      throw new Error(`Outgoing commit unavailable: ${local}`);
    const commit = revision.stdout.trim();
    if (checks.get(commit) === null) continue;
    const comparison =
      remote && !/^0+$/.test(remote)
        ? await git([
            "diff",
            "--name-only",
            "-z",
            "--no-renames",
            `${remote}^{commit}`,
            commit,
            "--",
          ])
        : null;
    const tests =
      comparison?.exitCode === 0
        ? selectTests(comparison.stdout.split("\0").filter(Boolean))
        : null;
    checks.set(
      commit,
      tests && [...new Set([...(checks.get(commit) ?? []), ...tests])].sort(),
    );
  }
  return checks;
}

async function requireCommittedFiles(git, checkout, commit, files) {
  const tree = await git(checkout, ["ls-tree", "-rz", commit, "--", ...files]);
  const regular = new Set(
    tree.stdout.split("\0").flatMap((entry) => {
      const match = /^100(?:644|755) blob [a-f0-9]+\t([^\0]+)$/s.exec(entry);
      return match ? [match[1]] : [];
    }),
  );
  for (const file of files) {
    if (tree.exitCode !== 0 || !regular.has(file))
      throw new Error(
        `Outgoing commit requires a tracked regular file: ${file}`,
      );
  }
}

async function checkoutCommittedFiles(git, checkout, commit) {
  const index = await git(checkout, [
    "-c",
    "core.sparseCheckout=false",
    "read-tree",
    commit,
  ]);
  if (index.exitCode !== 0)
    throw new Error("Could not load the outgoing Git index");

  // Round-trip raw file names when asking Git about attributes on the outgoing index.
  const encoding = "latin1";
  const files = await git(checkout, ["ls-files", "-z"], { encoding });
  if (files.exitCode !== 0)
    throw new Error("Could not list outgoing Git paths");
  if (
    files.stdout.split("\0").some((file) => /^node_modules(?:\/|$)/i.test(file))
  ) {
    throw new Error(
      "Outgoing commit tracks node_modules. Remove it from the commit before pushing.",
    );
  }
  const attributes = await git(
    checkout,
    ["check-attr", "--cached", "--all", "-z", "--stdin"],
    {
      encoding,
      input: Buffer.from(files.stdout, encoding),
    },
  );
  if (attributes.exitCode !== 0)
    throw new Error("Could not inspect outgoing checkout attributes");
  const fields = attributes.stdout.split("\0");
  const filters = new Set();
  if (fields.some((field, index) => index % 3 === 1 && field === "filter")) {
    const config = await git(
      checkout,
      ["config", "-z", "--get-regexp", "^filter\\..*\\.(smudge|process)$"],
      { encoding },
    );
    if (config.exitCode !== 0 && config.exitCode !== 1)
      throw new Error("Could not inspect Git checkout filter configuration");
    const commands = new Map();
    for (const entry of config.stdout.split("\0").filter(Boolean)) {
      const separator = entry.indexOf("\n");
      if (separator !== -1)
        commands.set(entry.slice(0, separator), entry.slice(separator + 1));
    }
    for (const [key, command] of commands) {
      if (command)
        filters.add(key.slice("filter.".length, key.lastIndexOf(".")));
    }
  }
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [file, attribute, value] = fields.slice(index, index + 3);
    if (
      (attribute === "filter" && filters.has(value)) ||
      (attribute === "ident" && value === "set") ||
      (attribute === "working-tree-encoding" && value !== "unset") ||
      (attribute === "eol" && value === "crlf")
    ) {
      throw new Error(
        `Checkout attribute ${attribute} can change the committed bytes for ${JSON.stringify(Buffer.from(file, encoding).toString("utf8"))}. Disable the transformation before pushing.`,
      );
    }
  }
  const copied = await git(checkout, [
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.eol=lf",
    "-c",
    "core.symlinks=true",
    "checkout-index",
    "--all",
    "--index",
    "--ignore-skip-worktree-bits",
  ]);
  if (copied.exitCode !== 0)
    throw new Error(
      "Could not materialize outgoing Git files with their committed file types",
    );
}

async function verifyCachedPnpmIntegrity(
  root,
  version,
  integrity,
  prepareCommand,
) {
  const home =
    process.env.COREPACK_HOME ??
    path.join(
      process.env.XDG_CACHE_HOME ??
        process.env.LOCALAPPDATA ??
        path.join(
          homedir(),
          process.platform === "win32" ? "AppData/Local" : ".cache",
        ),
      "node/corepack",
    );
  const metadata = path.resolve(root, home, "v1", "pnpm", version, ".corepack");
  // Corepack compares the digest on download, while cache hits reuse this record.
  let cached;
  try {
    cached = JSON.parse(await readFile(metadata, "utf8"));
  } catch {
    throw new Error(
      `Cache metadata unavailable for pnpm@${version}. Seed the outgoing pinned package manager and retry:\n${prepareCommand}`,
    );
  }
  if (cached?.hash !== integrity.toLowerCase()) {
    throw new Error(
      `Cached pnpm@${version} integrity does not match the outgoing pin. Use a Corepack cache with the required digest or correct the committed pin.`,
    );
  }
}

async function checkCommit({
  commit,
  selected,
  root,
  git,
  run,
  fnm,
  probe,
  signal,
  localInstructionContext,
  stdout,
  stderr,
}) {
  const temporary = await mkdtemp(
    path.join(await realpath(tmpdir()), "ai-pre-push-"),
  );
  const checkout = path.join(temporary, ".ai");
  let registered = false;
  try {
    const added = await git(root, [
      "-c",
      "core.hooksPath=/dev/null",
      "worktree",
      "add",
      "--no-checkout",
      "--detach",
      checkout,
      commit,
    ]);
    if (added.exitCode !== 0)
      throw new Error("Could not check out outgoing commit");
    registered = true;
    signal?.throwIfAborted();
    await checkoutCommittedFiles(git, checkout, commit);
    signal?.throwIfAborted();
    const healthScript = "scripts/maintenance/health-check.mjs";
    const workspaceFile = "pnpm-workspace.yaml";
    const workspace = await lstat(path.join(checkout, workspaceFile)).catch(
      (error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      },
    );
    await requireCommittedFiles(git, checkout, commit, [
      ".node-version",
      "package.json",
      "pnpm-lock.yaml",
      healthScript,
      ...(workspace ? [workspaceFile] : []),
    ]);

    const inputs = await localInstructionContext({
      root,
      checkout,
      git,
      stderr,
    });
    for (const [relative, content] of inputs) {
      const destination = path.join(checkout, relative);
      await mkdir(content === null ? destination : path.dirname(destination), {
        recursive: true,
      });
      if (content !== null)
        await writeFile(destination, content, { flag: "wx" });
    }

    const node = (await readFile(path.join(checkout, ".node-version"), "utf8"))
      .trim()
      .replace(/^v/, "");
    const { packageManager } = JSON.parse(
      await readFile(path.join(checkout, "package.json"), "utf8"),
    );
    const pin =
      typeof packageManager === "string" &&
      /^pnpm@(\d+\.\d+\.\d+)(?:\+(sha(?:1|224|256|384|512)\.[a-fA-F0-9]+))?$/.exec(
        packageManager,
      );
    if (!/^\d+\.\d+\.\d+$/.test(node) || !pin) {
      throw new Error("Outgoing commit must pin exact Node and pnpm versions");
    }
    const [, version, integrity] = pin;
    const runtimeArgs = ["exec", `--using=${node}`, "--"];
    const toolchain = [...runtimeArgs, "corepack", packageManager];
    const prepareCommand = `rtk proxy fnm ${runtimeArgs.join(" ")} env COREPACK_ENABLE_NETWORK=1 corepack install --global ${packageManager}`;
    if (integrity) {
      await verifyCachedPnpmIntegrity(root, version, integrity, prepareCommand);
    }
    const pnpm = (args, cwd, overrides) =>
      run(fnm, [...toolchain, ...args], cwd, overrides);
    const lookupEnv = {
      COREPACK_ENABLE_PROJECT_SPEC: "0",
      COREPACK_ENABLE_AUTO_PIN: "0",
      GIT_ALLOW_PROTOCOL: "",
    };
    // Resolve settings in a clean package on the source repository's filesystem.
    const config = await pnpm(
      ["--ignore-workspace", "config", "get", "store-dir", "--json"],
      probe,
      lookupEnv,
    );
    let store = config;
    if (config.exitCode === 0) {
      const configuredStore = JSON.parse(config.stdout.trim() || "null");
      const storeArgs = configuredStore
        ? [`--store-dir=${path.resolve(root, configuredStore)}`]
        : [];
      store = await pnpm(
        ["--ignore-workspace", ...storeArgs, "store", "path"],
        probe,
        lookupEnv,
      );
    }
    const storePath = store.stdout.trimEnd();
    if (store.exitCode !== 0 || !path.isAbsolute(storePath)) {
      throw new Error(
        `Could not resolve the offline pnpm store for ${commit}. Check the source checkout's pnpm store configuration and prepare the pinned runtime:\n` +
          `rtk proxy fnm install ${node}\n` +
          prepareCommand,
      );
    }
    // pnpm's Git fetcher can try a transport on an offline store miss.
    const modules = path.join(checkout, "node_modules");
    const projectArgs = [
      "--lockfile=true",
      "--config.git-branch-lockfile=false",
      "--config.merge-git-branch-lockfiles=false",
      ...(workspace
        ? ["--ignore-workspace=false", "--workspace-packages=.", "--filter=."]
        : ["--ignore-workspace"]),
      "--lockfile-dir=.",
    ];
    const install = await pnpm(
      [
        ...projectArgs,
        "install",
        "--offline",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--ignore-pnpmfile",
        "--prod=false",
        "--global=false",
        "--config.enable-global-virtual-store=false",
        `--modules-dir=${modules}`,
        `--virtual-store-dir=${path.join(modules, ".pnpm")}`,
        `--config.bin=${path.join(modules, ".bin")}`,
        `--store-dir=${storePath}`,
      ],
      checkout,
      {
        GIT_ALLOW_PROTOCOL: "",
        ...(workspace ? { PNPM_CONFIG_WORKSPACE_DIR: checkout } : {}),
      },
    );
    if (install.exitCode !== 0) {
      const code = /\bERR_PNPM_[A-Z0-9_]{1,64}\b/.exec(
        `${install.stderr}\n${install.stdout}`,
      )?.[0];
      const workspaceEnv = workspace
        ? 'env PNPM_CONFIG_WORKSPACE_DIR="$PWD" '
        : "";
      const setupCommand = `rtk proxy fnm ${runtimeArgs.join(" ")} ${workspaceEnv}corepack ${packageManager} ${projectArgs.join(" ")} install`;
      const diagnosis = `Offline setup failed for ${commit}${code ? ` (${code})` : ""}.`;
      if (
        code === "ERR_PNPM_OUTDATED_LOCKFILE" ||
        code === "ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE" ||
        code === "ERR_PNPM_LOCKFILE_CONFIG_MISMATCH"
      ) {
        throw new Error(
          `${diagnosis} Regenerate pnpm-lock.yaml with the outgoing manifest and workspace settings, commit it, and retry:\n` +
            `${setupCommand} --lockfile-only --no-frozen-lockfile --ignore-scripts --ignore-pnpmfile`,
        );
      }
      const quotedStore = `'${storePath.replaceAll("'", "'\\''")}'`;
      throw new Error(
        `${diagnosis} In a checkout of that commit, prepare the cache and retry:\n` +
          `rtk proxy fnm install ${node}\n` +
          `${setupCommand} --frozen-lockfile --ignore-scripts --ignore-pnpmfile --prod=false --store-dir=${quotedStore}`,
      );
    }
    const tests = selected?.some(
      (test) => !existsSync(path.join(checkout, test)),
    )
      ? null
      : selected;
    if (tests?.length)
      await requireCommittedFiles(git, checkout, commit, tests);
    stdout(
      tests === null
        ? "Pre-push: full regression"
        : `Pre-push: ${tests.length} affected test file(s)`,
    );
    const health = await run(
      fnm,
      [
        ...runtimeArgs,
        "node",
        healthScript,
        ...(tests === null ? ["--full"] : []),
      ],
      checkout,
    );
    if (health.stdout.trim()) stdout(health.stdout.trimEnd());
    if (health.stderr.trim()) stderr(health.stderr.trimEnd());
    if (health.exitCode !== 0) return false;
    if (!tests?.length) return true;

    const regression = await run(
      fnm,
      [...runtimeArgs, "node", "--import", "tsx", "--test", ...tests],
      checkout,
    );
    if (regression.stdout.trim()) stdout(regression.stdout.trimEnd());
    if (regression.stderr.trim()) stderr(regression.stderr.trimEnd());
    return regression.exitCode === 0;
  } finally {
    if (registered) {
      const removed = await git(root, [
        "worktree",
        "remove",
        "--force",
        checkout,
      ]);
      if (removed.exitCode !== 0)
        throw new Error(`Could not remove pre-push checkout: ${checkout}`);
    }
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function runPrePush({
  updates,
  hook = false,
  root = workflowRoot,
  commandExecutor = execute,
  signal,
  stdout = console.log,
  stderr = console.error,
} = {}) {
  if (hook && !updates) return true;
  const env = {
    ...process.env,
    PATH: (process.env.PATH ?? "")
      .split(path.delimiter)
      .filter(
        (entry) =>
          path.isAbsolute(entry) &&
          !/[/\\]node_modules[/\\]\.bin(?:[/\\]|$)/.test(path.normalize(entry)),
      )
      .join(path.delimiter),
  };
  if (!env.PATH) {
    throw new Error(
      "Pre-push setup is unavailable. Add the installed Git and fnm directories to PATH and retry.",
    );
  }
  const gitEnvironment = await commandExecutor({
    command: "git",
    args: ["rev-parse", "--local-env-vars"],
    cwd: root,
    env,
  });
  if (gitEnvironment.exitCode !== 0)
    throw new Error("Could not resolve Git's checkout environment");
  // Source expressions can depend on the same `git -c` or environment config as the push.
  const sourceConfig = {};
  for (const key of Object.keys(env)) {
    if (
      /^GIT_CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_\d+)$/.test(key) ||
      key === "GIT_NO_REPLACE_OBJECTS" ||
      key === "GIT_REPLACE_REF_BASE"
    ) {
      sourceConfig[key] = env[key];
      delete env[key];
    }
  }
  for (const key of gitEnvironment.stdout.trim().split(/\s+/)) delete env[key];
  delete env.GIT_ATTR_SOURCE;
  if (env.COREPACK_HOME)
    env.COREPACK_HOME = path.resolve(root, env.COREPACK_HOME);
  Object.assign(env, {
    COREPACK_ENABLE_NETWORK: "0",
    COREPACK_ENV_FILE: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    PNPM_CONFIG_OFFLINE: "true",
    PNPM_CONFIG_IGNORE_SCRIPTS: "true",
    PNPM_CONFIG_IGNORE_PNPMFILE: "true",
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
    pnpm_config_verify_deps_before_run: "false",
  });
  const run = (command, args, cwd, overrides) => {
    signal?.throwIfAborted();
    return commandExecutor({
      command,
      args,
      cwd,
      env: { ...env, ...overrides },
      signal,
    });
  };
  // Let Git finish registering or removing the temporary worktree before handling cancellation.
  const git = (cwd, args, options) =>
    commandExecutor({ command: "git", args, cwd, env, ...options });
  const format = await git(root, ["rev-parse", "--show-object-format"]);
  const width = { sha1: 40, sha256: 64 }[format.stdout.trim()];
  if (format.exitCode !== 0 || !width)
    throw new Error("Unknown Git object format");
  const sourceEnv = { ...env, ...sourceConfig };
  if (!Object.hasOwn(sourceConfig, "GIT_NO_REPLACE_OBJECTS"))
    delete sourceEnv.GIT_NO_REPLACE_OBJECTS;
  const checks = await outgoingChecks(
    updates,
    (args) => git(root, args),
    width,
    (args) => git(root, args, { env: sourceEnv }),
  );
  if (!checks.size) {
    const health = await run(
      process.execPath,
      [path.join(root, "scripts/maintenance/health-check.mjs")],
      root,
    );
    if (health.stdout.trim()) stdout(health.stdout.trimEnd());
    if (health.stderr.trim()) stderr(health.stderr.trimEnd());
    return health.exitCode === 0;
  }
  const gitDirectory = await git(root, ["rev-parse", "--absolute-git-dir"]);
  const gitDirectoryPath = gitDirectory.stdout.replace(/\n$/, "");
  if (gitDirectory.exitCode !== 0 || !path.isAbsolute(gitDirectoryPath))
    throw new Error("Could not resolve the source Git directory");
  const probe = await mkdtemp(path.join(gitDirectoryPath, "ai-pre-push-"));
  try {
    await writeFile(path.join(probe, "package.json"), "{}\n", { flag: "wx" });
    const { localInstructionContext, validateParentIndex } =
      await loadVerificationContext(probe);
    if (
      !(await validateParentIndex({
        root,
        stdout,
        stderr,
        commandExecutor: ({ command, args, cwd }) => run(command, args, cwd),
      }))
    ) {
      return false;
    }
    const launcher = await run("/bin/sh", ["-c", "command -v fnm"], root);
    const fnm = launcher.stdout.trim();
    if (launcher.exitCode !== 0 || !path.isAbsolute(fnm)) {
      throw new Error(
        "Pre-push setup is unavailable. Add the installed fnm directory to PATH and retry.",
      );
    }
    for (const [commit, selected] of checks) {
      stdout(`Pre-push: checking ${commit}`);
      try {
        if (
          await checkCommit({
            commit,
            selected,
            root,
            git,
            run,
            fnm,
            probe,
            signal,
            localInstructionContext,
            stdout,
            stderr,
          })
        ) {
          stdout(`PASS pre-push ${commit}`);
          continue;
        }
      } catch (error) {
        stderr(error.message);
      }
      stderr(`FAIL pre-push ${commit}`);
      return false;
    }
    return true;
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("Pre-push interrupted"));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const updates = process.stdin.isTTY ? "" : readFileSync(0, "utf8");
    process.exitCode = (await runPrePush({
      updates,
      hook: process.argv[2] === "--git-hook",
      signal: controller.signal,
    }))
      ? 0
      : 1;
  } catch (error) {
    console.error(`FAIL pre-push: ${error.message}`);
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}
