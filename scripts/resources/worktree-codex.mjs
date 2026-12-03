import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { prepareResourceParents, worktreeResourcePaths } from "./store.mjs";

function readPermissionConfig(root) {
  const server = spawn("codex", ["app-server", "--listen", "stdio://"], {
    cwd: root,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const output = createInterface({ input: server.stdout });
  const timeout = setTimeout(() => server.kill(), 5000);
  const configuration = new Promise((resolve, reject) => {
    const fail = () =>
      reject(
        new Error("Could not read the local Codex permission configuration"),
      );
    const send = (message) =>
      server.stdin.write(`${JSON.stringify(message)}\n`);
    server.once("error", fail);
    server.once("exit", fail);
    server.stdin.on("error", fail);
    output.on("line", (line) => {
      try {
        const message = JSON.parse(line);
        if (message.id === 1 && message.result) {
          send({ method: "initialized" });
          send({ id: 2, method: "config/read", params: { cwd: root } });
        } else if (message.id === 2 && message.result?.config) {
          resolve(message.result.config);
        } else if ([1, 2].includes(message.id) && message.error) {
          fail();
        }
      } catch {
        fail();
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: {
        clientInfo: {
          name: "worktree_resources",
          title: "Worktree Resource Permissions",
          version: "1.0.0",
        },
      },
    });
  });
  return configuration.finally(() => {
    clearTimeout(timeout);
    output.close();
    server.stdin.end();
    server.kill();
  });
}

function runCodex(root, args) {
  const child = spawn("codex", args, { cwd: root, stdio: "inherit" });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

function scopedPermissionConfig(workspace, paths, current) {
  if (current.sandbox_mode || current.sandbox_workspace_write)
    throw new Error(
      "The local CLI uses legacy sandbox settings. Use a supported named permissions profile to start this worktree task.",
    );
  const base = current.default_permissions ?? ":workspace";
  if (base !== ":workspace")
    throw new Error(
      "For a custom permissions policy, start with its approved task-scoped profile and run check-writes in the new session.",
    );

  const writable = [
    paths.sourcePlan,
    paths.markerStaging,
    path.dirname(paths.manifest),
    paths.lock,
  ];
  if ([workspace, ...writable].some((entry) => /[\\*?\[\]{}]/.test(entry)))
    throw new Error(
      "Codex cannot safely express these resource paths as exact permission rules.",
    );
  const quote = JSON.stringify;
  const filesystem = [
    [workspace, "read"],
    ...writable.map((entry) => [entry, "write"]),
  ]
    .map(([entry, access]) => `${quote(entry)}=${quote(access)}`)
    .join(",");
  const profile = `worktree-resources-${randomUUID()}`;
  return {
    profile,
    args: [
      "-c",
      `permissions.${profile}={extends=${quote(base)},filesystem={${filesystem}}}`,
      "-c",
      `default_permissions=${quote(profile)}`,
    ],
  };
}

export async function launchCodexWorktree(input) {
  const { workspace, plan, root } = input;
  const helper = path.join(
    workspace,
    ".ai",
    "scripts",
    "resources",
    "task-resources.mjs",
  );
  if (path.dirname(helper) !== path.dirname(fileURLToPath(import.meta.url)))
    throw new Error(
      "Start the worktree with the original workspace's resource helper.",
    );
  const paths = await worktreeResourcePaths(input);
  const current = await readPermissionConfig(root);
  const { profile, args } = scopedPermissionConfig(workspace, paths, current);
  await prepareResourceParents(paths);
  const checked = await runCodex(root, [
    "sandbox",
    "--permission-profile",
    profile,
    "--include-managed-config",
    ...args,
    "--",
    process.execPath,
    helper,
    "check-writes",
    "--workspace",
    workspace,
    "--plan",
    plan,
    "--root",
    root,
  ]);
  if (checked !== 0)
    throw new Error(
      "Codex could not verify the task resource permissions. Use a supported profile and continue from the saved plan in the existing worktree.",
    );
  return runCodex(root, ["--no-daemon", "-C", root, ...args]);
}
