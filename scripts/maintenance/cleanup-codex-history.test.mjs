import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rename,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { cleanupConfirmed, createInventory } from "./cleanup-codex-history.mjs";

const now = Date.UTC(2026, 10, 20, 12, 0, 0);
const millisecondsPerDay = 24 * 60 * 60 * 1000;
const retentionDays = 3;
const confirmation = `DELETE_CODEX_SESSIONS_OLDER_THAN_${retentionDays}_DAYS`;
const retentionMs = retentionDays * millisecondsPerDay;
const cutoffMs = now - retentionMs;
const helperPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "cleanup-codex-history.mjs",
);
const forbidLiveHome = `data:text/javascript,${encodeURIComponent(`
  import os from "node:os";
  os.userInfo = () => process.exit(99);
`)}`;
const useFixtureHome = (homeDirectory) =>
  `data:text/javascript,${encodeURIComponent(`
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import os from "node:os";

    os.userInfo = () => ({ homedir: ${JSON.stringify(homeDirectory)} });
    const spawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) =>
      command === "lsof"
        ? spawn(process.execPath, ["--eval", ""], options)
        : spawn(command, args, options);
    syncBuiltinESMExports();
  `)}`;

const runHelper = (args, homeDirectory) =>
  spawnSync(
    process.execPath,
    [
      "--import",
      homeDirectory ? useFixtureHome(homeDirectory) : forbidLiveHome,
      helperPath,
      ...args,
    ],
    {
      encoding: "utf8",
    },
  );

const makeFixture = async () => {
  const homeDirectory = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "session-prune-")),
  );
  return { homeDirectory };
};

const writeSession = async ({
  ageMs = retentionMs + 1,
  homeDirectory,
  name = "thread.jsonl",
  profile = ".codex",
  content = "session",
}) => {
  const targetPath = path.join(
    homeDirectory,
    profile,
    "sessions",
    "2026",
    "11",
    name,
  );
  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, content);
  const time = new Date(now - ageMs);
  await utimes(targetPath, time, time);
  return targetPath;
};

const openPaths = () => new Set();

test("inventory includes every real profile and uses the requested cutoff", async () => {
  const fixture = await makeFixture();
  const oldSession = await writeSession({
    homeDirectory: fixture.homeDirectory,
  });
  await writeSession({
    ageMs: retentionMs,
    homeDirectory: fixture.homeDirectory,
    name: "cutoff.jsonl",
  });
  await writeSession({
    ageMs: retentionMs - 1,
    homeDirectory: fixture.homeDirectory,
    name: "recent.jsonl",
    profile: ".codex-work",
  });
  await writeSession({
    ageMs: retentionMs - 1,
    homeDirectory: fixture.homeDirectory,
    name: "custom-name.jsonl",
    profile: ".codex-paired profile",
  });
  await mkdir(path.join(fixture.homeDirectory, ".codex-empty"), {
    recursive: true,
  });

  const inventory = await createInventory({
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: openPaths,
  });

  assert.equal(inventory.status, "ready");
  assert.equal(inventory.candidates.length, 1);
  assert.equal(inventory.candidates[0].absolutePath, oldSession);
  assert.deepEqual(
    inventory.profiles.map((profile) => [
      profile.profile,
      profile.eligibleFiles,
      profile.retainedFiles,
    ]),
    [
      [1, 1, 1],
      [2, 0, 0],
      [3, 0, 1],
      [4, 0, 1],
    ],
  );
  assert.doesNotMatch(
    JSON.stringify({
      blockers: inventory.blockers,
      profiles: inventory.profiles,
    }),
    /paired profile/,
  );
});

test("inventory blocks profile and session symlinks without following them", async () => {
  const fixture = await makeFixture();
  const outside = await mkdtemp(
    path.join(os.tmpdir(), "session-prune-outside-"),
  );
  await writeSession({ homeDirectory: outside });
  await symlink(outside, path.join(fixture.homeDirectory, ".codex-link"));
  await writeSession({
    homeDirectory: fixture.homeDirectory,
    profile: ".codex-real",
  });
  await symlink(
    path.join(outside, ".codex", "sessions", "2026"),
    path.join(fixture.homeDirectory, ".codex-real", "sessions", "linked"),
  );

  const inventory = await createInventory({
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: openPaths,
  });

  assert.equal(inventory.status, "blocked");
  assert.equal(inventory.preview, null);
  assert.deepEqual(
    inventory.blockers.map((blocker) => blocker.profile),
    [1, 2],
  );
  await assert.doesNotReject(
    readFile(
      path.join(outside, ".codex", "sessions", "2026", "11", "thread.jsonl"),
    ),
  );
});

test("inventory excludes open old sessions", async () => {
  const fixture = await makeFixture();
  const activeSession = await writeSession({
    homeDirectory: fixture.homeDirectory,
  });
  const inventory = await createInventory({
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: async () => new Set([activeSession]),
  });

  assert.equal(inventory.status, "ready");
  assert.equal(inventory.candidates.length, 0);
  assert.equal(inventory.profiles[0].activeFiles, 1);
});

test("inventory fails closed when open sessions cannot be inspected", async () => {
  const fixture = await makeFixture();
  await writeSession({ homeDirectory: fixture.homeDirectory });

  const inventory = await createInventory({
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: async () => {
      throw new Error("unavailable");
    },
  });

  assert.equal(inventory.status, "blocked");
  assert.equal(inventory.preview, null);
  assert.deepEqual(inventory.profiles, []);
});

test("cleanup rejects missing, malformed, cancelled, legacy, and wrong-day replies", async () => {
  const fixture = await makeFixture();
  const oldSession = await writeSession({
    homeDirectory: fixture.homeDirectory,
  });
  const inventory = await createInventory({
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: openPaths,
  });

  for (const reply of [
    undefined,
    `${confirmation} `,
    confirmation.toLowerCase(),
    "CANCEL",
    "PROCEED_CLEAN_CODEX_SESSIONS",
    `CLEAN_CODEX_SESSIONS_OLDER_THAN_${retentionDays}_DAYS`,
    `DELETE_CODEX_SESSIONS_OLDER_THAN_${retentionDays + 1}_DAYS`,
  ]) {
    const result = await cleanupConfirmed({
      confirmation: reply,
      cutoffMs,
      retentionDays,
      homeDirectory: fixture.homeDirectory,
      openPathsProvider: openPaths,
      preview: inventory.preview,
    });

    assert.deepEqual(result, { status: "cancelled" }, JSON.stringify(reply));
    assert.equal(await readFile(oldSession, "utf8"), "session");
  }
});

test("cleanup rejects a stale preview before deleting any session", async () => {
  const fixture = await makeFixture();
  const oldSession = await writeSession({
    homeDirectory: fixture.homeDirectory,
  });
  const inventory = await createInventory({
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: openPaths,
  });
  const newSession = await writeSession({
    homeDirectory: fixture.homeDirectory,
    name: "newly-discovered.jsonl",
  });

  const result = await cleanupConfirmed({
    confirmation,
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: openPaths,
    preview: inventory.preview,
  });

  assert.equal(result.status, "stale-preview");
  assert.notEqual(result.inventory.preview, inventory.preview);
  assert.equal(await readFile(oldSession, "utf8"), "session");
  assert.equal(await readFile(newSession, "utf8"), "session");
});

test("cleanup refuses a session opened after the preview", async () => {
  const fixture = await makeFixture();
  const oldSession = await writeSession({
    homeDirectory: fixture.homeDirectory,
  });
  let calls = 0;
  const dynamicOpenPaths = async () => {
    calls += 1;
    return calls >= 3 ? new Set([oldSession]) : new Set();
  };
  const inventory = await createInventory({
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: dynamicOpenPaths,
  });

  const result = await cleanupConfirmed({
    confirmation,
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: dynamicOpenPaths,
    preview: inventory.preview,
  });

  assert.equal(result.status, "stale-preview");
  assert.equal(await readFile(oldSession, "utf8"), "session");
});

test("cleanup refuses a replaced session tree without following its symlink", async () => {
  const fixture = await makeFixture();
  const oldSession = await writeSession({
    homeDirectory: fixture.homeDirectory,
  });
  const outside = await mkdtemp(
    path.join(os.tmpdir(), "session-prune-outside-"),
  );
  const outsideSession = await writeSession({ homeDirectory: outside });
  const profilePath = path.join(fixture.homeDirectory, ".codex");
  let calls = 0;
  const replaceSessionTree = async () => {
    calls += 1;
    if (calls === 3) {
      await rename(
        path.join(profilePath, "sessions"),
        path.join(profilePath, "sessions-original"),
      );
      await symlink(
        path.join(outside, ".codex", "sessions"),
        path.join(profilePath, "sessions"),
      );
    }
    return new Set();
  };
  const inventory = await createInventory({
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: replaceSessionTree,
  });

  const result = await cleanupConfirmed({
    confirmation,
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: replaceSessionTree,
    preview: inventory.preview,
  });

  assert.equal(result.status, "stale-preview");
  assert.equal(await readFile(outsideSession, "utf8"), "session");
  assert.equal(
    await readFile(
      path.join(profilePath, "sessions-original", "2026", "11", "thread.jsonl"),
      "utf8",
    ),
    "session",
  );
  assert.equal(await readFile(oldSession, "utf8"), "session");
});

test("cleanup refuses a replaced profile without following its symlink", async () => {
  const fixture = await makeFixture();
  await writeSession({ homeDirectory: fixture.homeDirectory });
  const outside = await mkdtemp(
    path.join(os.tmpdir(), "session-prune-outside-"),
  );
  const outsideSession = await writeSession({ homeDirectory: outside });
  const profilePath = path.join(fixture.homeDirectory, ".codex");
  let calls = 0;
  const replaceProfile = async () => {
    calls += 1;
    if (calls === 3) {
      await rename(
        profilePath,
        path.join(fixture.homeDirectory, ".codex-original"),
      );
      await symlink(path.join(outside, ".codex"), profilePath);
    }
    return new Set();
  };
  const inventory = await createInventory({
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: replaceProfile,
  });

  const result = await cleanupConfirmed({
    confirmation,
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: replaceProfile,
    preview: inventory.preview,
  });

  assert.equal(result.status, "stale-preview");
  assert.equal(await readFile(outsideSession, "utf8"), "session");
  assert.equal(
    await readFile(
      path.join(
        fixture.homeDirectory,
        ".codex-original",
        "sessions",
        "2026",
        "11",
        "thread.jsonl",
      ),
      "utf8",
    ),
    "session",
  );
});

test("cleanup reports partial deletion when a later session becomes active", async () => {
  const fixture = await makeFixture();
  const firstSession = await writeSession({
    homeDirectory: fixture.homeDirectory,
    name: "first.jsonl",
  });
  const secondSession = await writeSession({
    homeDirectory: fixture.homeDirectory,
    name: "second.jsonl",
  });
  let calls = 0;
  const dynamicOpenPaths = async () => {
    calls += 1;
    return calls >= 4 ? new Set([secondSession]) : new Set();
  };
  const inventory = await createInventory({
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: dynamicOpenPaths,
  });

  const result = await cleanupConfirmed({
    confirmation,
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: dynamicOpenPaths,
    preview: inventory.preview,
  });

  assert.equal(result.status, "partial");
  assert.equal(result.deletedFiles, 1);
  await assert.rejects(readFile(firstSession));
  assert.equal(await readFile(secondSession, "utf8"), "session");
});

test("cleanup removes only eligible sessions and retains session directories", async () => {
  const fixture = await makeFixture();
  const oldSession = await writeSession({
    homeDirectory: fixture.homeDirectory,
    profile: ".codex-old",
  });
  const recentSession = await writeSession({
    ageMs: retentionMs - 1,
    homeDirectory: fixture.homeDirectory,
    name: "recent.jsonl",
  });
  const database = path.join(
    fixture.homeDirectory,
    ".codex-old",
    "thread_history_1.sqlite",
  );
  await writeFile(database, "index");
  const inventory = await createInventory({
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: openPaths,
  });

  const result = await cleanupConfirmed({
    confirmation,
    cutoffMs,
    retentionDays,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: openPaths,
    preview: inventory.preview,
  });

  assert.equal(result.status, "removed");
  await assert.rejects(readFile(oldSession));
  assert.equal(await readFile(recentSession, "utf8"), "session");
  assert.equal(await readFile(database, "utf8"), "index");
  assert.equal(result.deletedFiles, 1);
  assert.equal(result.retainedSessionDirectories, 4);
});

test("the CLI rejects a caller-supplied home directory", async () => {
  const fixture = await makeFixture();
  const result = runHelper(["inventory", "--home", fixture.homeDirectory]);

  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /cleanup-sessions helper rejected the request/);
});

test("the CLI accepts only the single-confirmation deletion contract", async () => {
  const { homeDirectory } = await makeFixture();
  const oldSession = await writeSession({ homeDirectory });
  const retentionArgs = [
    "--retention-days",
    String(retentionDays),
    "--cutoff-ms",
    String(cutoffMs),
  ];
  const inventory = runHelper(["inventory", ...retentionArgs], homeDirectory);
  assert.equal(inventory.status, 0, inventory.stderr);
  const { preview } = JSON.parse(inventory.stdout);
  const args = ["cleanup-confirmed", ...retentionArgs, "--preview", preview];

  for (const invalidArgs of [
    [],
    [
      "--scope",
      `CLEAN_CODEX_SESSIONS_OLDER_THAN_${retentionDays}_DAYS`,
      "--confirmation",
      "PROCEED_CLEAN_CODEX_SESSIONS",
    ],
    ["--scope", confirmation, "--confirmation", confirmation],
  ]) {
    const rejected = runHelper([...args, ...invalidArgs], homeDirectory);
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, "");
    assert.match(
      rejected.stderr,
      /cleanup-sessions helper rejected the request/,
    );
    assert.equal(await readFile(oldSession, "utf8"), "session");
  }

  const result = runHelper(
    [...args, "--confirmation", confirmation],
    homeDirectory,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, "removed");
  await assert.rejects(readFile(oldSession), { code: "ENOENT" });
});

test("inventory derives the cutoff from the selected days and reuses it", async () => {
  const fixture = await makeFixture();
  const options = {
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: openPaths,
    retentionDays,
  };
  const before = Date.now();
  const inventory = await createInventory(options);

  assert.equal(inventory.status, "ready");
  assert.equal(inventory.retentionDays, retentionDays);
  assert.ok(inventory.cutoffMs >= before - retentionMs);
  assert.ok(inventory.cutoffMs <= Date.now() - retentionMs);
  const refreshed = await createInventory({
    ...options,
    cutoffMs: inventory.cutoffMs,
  });
  assert.equal(refreshed.preview, inventory.preview);
});

test("cleanup requires the preview and confirmation for the selected days and cutoff", async () => {
  const fixture = await makeFixture();
  const oldSession = await writeSession({
    homeDirectory: fixture.homeDirectory,
  });
  const options = {
    cutoffMs,
    homeDirectory: fixture.homeDirectory,
    openPathsProvider: openPaths,
    retentionDays,
  };
  const inventory = await createInventory(options);
  const confirmed = {
    ...options,
    confirmation,
    preview: inventory.preview,
  };
  const differentDays = retentionDays - 1;

  const mismatchedConfirmation = await cleanupConfirmed({
    ...confirmed,
    retentionDays: differentDays,
  });
  assert.equal(mismatchedConfirmation.status, "cancelled");
  const mismatchedPreview = await cleanupConfirmed({
    ...confirmed,
    retentionDays: differentDays,
    confirmation: `DELETE_CODEX_SESSIONS_OLDER_THAN_${differentDays}_DAYS`,
  });
  assert.equal(mismatchedPreview.status, "stale-preview");
  const changedCutoff = await cleanupConfirmed({
    ...confirmed,
    cutoffMs: cutoffMs + 1,
  });
  assert.equal(changedCutoff.status, "stale-preview");
  assert.equal(await readFile(oldSession, "utf8"), "session");
});

test("the CLI requires a positive whole number of retention days", () => {
  for (const args of [
    [],
    ["--retention-days", "0"],
    ["--retention-days", "-1"],
    ["--retention-days", "1.5"],
    ["--retention-days", "99999999999999999"],
  ]) {
    const result = runHelper(["inventory", ...args]);

    assert.equal(result.status, 1, JSON.stringify(args));
    if (result.stdout) {
      const inventory = JSON.parse(result.stdout);
      assert.equal(inventory.status, "blocked");
      assert.equal(
        inventory.blockers[0].reason,
        "retention period or cutoff could not be verified",
      );
    } else {
      assert.match(
        result.stderr,
        /cleanup-sessions helper rejected the request/,
      );
    }
  }
});

test("the CLI rejects a cutoff newer than the selected retention period", () => {
  const result = runHelper([
    "inventory",
    "--retention-days",
    String(retentionDays),
    "--cutoff-ms",
    String(Date.now()),
  ]);

  assert.equal(result.status, 1);
  const inventory = JSON.parse(result.stdout);
  assert.equal(inventory.status, "blocked");
  assert.equal(
    inventory.blockers[0].reason,
    "retention period or cutoff could not be verified",
  );
});

test("the default home ignores a forged HOME environment variable", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { currentUserHome } from ${JSON.stringify(helperPath)}; process.stdout.write(currentUserHome() === process.env.HOME ? "same" : "different");`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, HOME: path.join(os.tmpdir(), "forged-home") },
    },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "different");
});
