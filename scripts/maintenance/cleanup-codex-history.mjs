#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FINAL_CONFIRMATION = "PROCEED_CLEAN_CODEX_SESSIONS";
export const scopeConfirmation = (retentionDays) =>
  `CLEAN_CODEX_SESSIONS_OLDER_THAN_${retentionDays}_DAYS`;

const millisecondsPerDay = 24 * 60 * 60 * 1000;
const isProfileName = (name) => name === ".codex" || name.startsWith(".codex-");
const nanosecondsPerMillisecond = 1000000n;
const secureUnlinkScript = fileURLToPath(
  new URL("./session-prune-unlink.py", import.meta.url),
);

export const currentUserHome = () => path.resolve(os.userInfo().homedir);

const isMissing = (error) => error?.code === "ENOENT";

const lstatOrUndefined = async (targetPath) => {
  try {
    return await lstat(targetPath, { bigint: true });
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
};

const isSafeDirectory = (stats) =>
  stats?.isDirectory() && !stats.isSymbolicLink();

const errorReason = (error) => {
  if (error?.code === "EACCES" || error?.code === "EPERM") {
    return "metadata could not be read";
  }
  return "filesystem state could not be verified";
};

const fingerprint = (stats) => ({
  device: stats.dev.toString(),
  inode: stats.ino.toString(),
  mtimeNs: stats.mtimeNs.toString(),
  size: stats.size.toString(),
});

const sizeOf = (stats) => Number(stats.size);
const modifiedAt = (stats) => Number(stats.mtimeNs / nanosecondsPerMillisecond);
const cutoffAt = (cutoffMs) =>
  BigInt(Math.trunc(cutoffMs)) * nanosecondsPerMillisecond;
const retentionIsValid = (retentionDays) =>
  Number.isSafeInteger(retentionDays) && retentionDays > 0;

const runLsof = () =>
  new Promise((resolve) => {
    const child = spawn("lsof", ["-Fn"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.on("error", () => resolve(undefined));
    child.on("close", (exitCode) =>
      resolve(exitCode === 0 ? stdout : undefined),
    );
  });

export const readOpenPaths = async () => {
  const output = await runLsof();
  if (output === undefined) {
    throw new Error("open session handles could not be inspected");
  }
  return new Set(
    output
      .split("\n")
      .filter((line) => line.startsWith("n/"))
      .map((line) => line.slice(1).replace(/ \(deleted\)$/, ""))
      .filter((entry) => path.isAbsolute(entry))
      .map((entry) => path.normalize(entry)),
  );
};

const isOpen = (candidatePath, openPaths) =>
  openPaths.has(path.normalize(candidatePath));

const profileSummary = (profile) => ({
  profile,
  status: "ready",
  eligibleFiles: 0,
  eligibleBytes: 0,
  activeFiles: 0,
  activeBytes: 0,
  retainedFiles: 0,
  retainedBytes: 0,
  oldestEligibleMtimeMs: undefined,
  newestEligibleMtimeMs: undefined,
});

const addEligible = (summary, stats) => {
  summary.eligibleFiles += 1;
  summary.eligibleBytes += sizeOf(stats);
  summary.oldestEligibleMtimeMs = Math.min(
    summary.oldestEligibleMtimeMs ?? modifiedAt(stats),
    modifiedAt(stats),
  );
  summary.newestEligibleMtimeMs = Math.max(
    summary.newestEligibleMtimeMs ?? modifiedAt(stats),
    modifiedAt(stats),
  );
};

const addActive = (summary, stats) => {
  summary.activeFiles += 1;
  summary.activeBytes += sizeOf(stats);
};

const addRetained = (summary, stats) => {
  summary.retainedFiles += 1;
  summary.retainedBytes += sizeOf(stats);
};

const publicSummary = (summary) => {
  const { oldestEligibleMtimeMs, newestEligibleMtimeMs, ...publicFields } =
    summary;
  return {
    ...publicFields,
    oldestEligibleMtimeMs: oldestEligibleMtimeMs ?? null,
    newestEligibleMtimeMs: newestEligibleMtimeMs ?? null,
  };
};

const collectSessionTree = async ({
  profilePath,
  profile,
  profileFingerprint,
  homeDirectory,
  homeFingerprint,
  cutoffMs,
  openPaths,
}) => {
  const summary = profileSummary(profile);
  const sessionRoot = path.join(profilePath, "sessions");
  const sessionStats = await lstatOrUndefined(sessionRoot);
  if (!sessionStats) {
    return {
      candidates: [],
      sessionDirectoryCount: 0,
      summary: { ...summary, status: "no-sessions" },
    };
  }
  if (!isSafeDirectory(sessionStats)) {
    throw new Error("sessions path is not a real directory");
  }

  const candidates = [];
  let sessionDirectoryCount = 0;
  const pending = [{ absolutePath: sessionRoot, relativePath: "" }];
  while (pending.length) {
    const directory = pending.pop();
    const directoryStats = await lstatOrUndefined(directory.absolutePath);
    if (!isSafeDirectory(directoryStats)) {
      throw new Error("session directory changed during inspection");
    }
    const entries = await readdir(directory.absolutePath, {
      withFileTypes: true,
    });
    for (const entry of entries.sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      const absolutePath = path.join(directory.absolutePath, entry.name);
      const relativePath = path.join(directory.relativePath, entry.name);
      const stats = await lstatOrUndefined(absolutePath);
      if (!stats) throw new Error("session entry changed during inspection");
      if (stats.isSymbolicLink()) {
        throw new Error("session tree contains a symbolic link");
      }
      if (stats.isDirectory()) {
        sessionDirectoryCount += 1;
        pending.push({ absolutePath, relativePath });
        continue;
      }
      if (!stats.isFile()) {
        throw new Error("session tree contains an unsupported entry");
      }
      if (stats.mtimeNs >= cutoffAt(cutoffMs)) {
        addRetained(summary, stats);
        continue;
      }
      if (isOpen(absolutePath, openPaths)) {
        addActive(summary, stats);
        continue;
      }
      addEligible(summary, stats);
      candidates.push({
        absolutePath,
        boundaries: {
          home: homeFingerprint,
          profile: profileFingerprint,
          sessions: fingerprint(sessionStats),
        },
        fingerprint: fingerprint(stats),
        homeDirectory,
        profileName: path.basename(profilePath),
        relativePath,
        sessionRoot,
      });
    }
  }
  return { candidates, sessionDirectoryCount, summary };
};

const previewHash = ({ cutoffMs, retentionDays, candidates }) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        cutoffMs,
        retentionDays,
        candidates: candidates
          .map((candidate) => ({
            fingerprint: candidate.fingerprint,
            profileName: candidate.profileName,
            relativePath: candidate.relativePath,
          }))
          .sort((left, right) =>
            `${left.profileName}/${left.relativePath}`.localeCompare(
              `${right.profileName}/${right.relativePath}`,
            ),
          ),
      }),
    )
    .digest("hex");

const validateHomeDirectory = async (homeDirectory) => {
  const stats = await lstatOrUndefined(homeDirectory);
  if (!isSafeDirectory(stats)) {
    throw new Error("home directory is not a real directory");
  }
  return stats;
};

export async function createInventory({
  cutoffMs: requestedCutoffMs,
  homeDirectory,
  openPathsProvider = readOpenPaths,
  retentionDays,
} = {}) {
  const latestCutoffMs = retentionIsValid(retentionDays)
    ? Date.now() - retentionDays * millisecondsPerDay
    : null;
  const cutoffMs =
    requestedCutoffMs === undefined ? latestCutoffMs : requestedCutoffMs;
  if (
    latestCutoffMs === null ||
    !Number.isSafeInteger(cutoffMs) ||
    cutoffMs < 0 ||
    cutoffMs > latestCutoffMs
  ) {
    return {
      blockers: [
        {
          profile: null,
          reason: "retention period or cutoff could not be verified",
        },
      ],
      cutoffMs: requestedCutoffMs ?? null,
      preview: null,
      profiles: [],
      status: "blocked",
    };
  }
  let absoluteHome;
  let homeStats;
  try {
    absoluteHome = path.resolve(homeDirectory ?? currentUserHome());
    homeStats = await validateHomeDirectory(absoluteHome);
    absoluteHome = await realpath(absoluteHome);
    homeStats = await validateHomeDirectory(absoluteHome);
  } catch {
    return {
      blockers: [
        { profile: null, reason: "home directory could not be verified" },
      ],
      cutoffMs,
      preview: null,
      profiles: [],
      status: "blocked",
    };
  }

  let openPaths;
  try {
    openPaths = await openPathsProvider();
  } catch {
    return {
      blockers: [
        {
          profile: null,
          reason: "open session handles could not be inspected",
        },
      ],
      cutoffMs,
      preview: null,
      profiles: [],
      status: "blocked",
    };
  }
  if (!(openPaths instanceof Set)) {
    return {
      blockers: [
        {
          profile: null,
          reason: "open session handles could not be inspected",
        },
      ],
      cutoffMs,
      preview: null,
      profiles: [],
      status: "blocked",
    };
  }

  let entries;
  try {
    entries = await readdir(absoluteHome, { withFileTypes: true });
  } catch {
    return {
      blockers: [
        { profile: null, reason: "profile directory could not be listed" },
      ],
      cutoffMs,
      preview: null,
      profiles: [],
      status: "blocked",
    };
  }

  const blockers = [];
  const profiles = [];
  const candidates = [];
  let retainedSessionDirectories = 0;
  for (const [profileIndex, entry] of entries
    .filter((candidate) => isProfileName(candidate.name))
    .sort((left, right) => left.name.localeCompare(right.name))
    .entries()) {
    const profilePath = path.join(absoluteHome, entry.name);
    try {
      const profileStats = await lstatOrUndefined(profilePath);
      if (!isSafeDirectory(profileStats)) {
        throw new Error("profile path is not a real directory");
      }
      const collected = await collectSessionTree({
        cutoffMs,
        homeDirectory: absoluteHome,
        homeFingerprint: fingerprint(homeStats),
        openPaths,
        profile: profileIndex + 1,
        profileFingerprint: fingerprint(profileStats),
        profilePath,
      });
      candidates.push(...collected.candidates);
      retainedSessionDirectories += collected.sessionDirectoryCount;
      profiles.push(publicSummary(collected.summary));
    } catch (error) {
      blockers.push({ profile: profileIndex + 1, reason: errorReason(error) });
    }
  }

  if (blockers.length) {
    return {
      blockers,
      cutoffMs,
      preview: null,
      profiles,
      status: "blocked",
    };
  }
  return {
    blockers,
    cutoffMs,
    preview: previewHash({ cutoffMs, retentionDays, candidates }),
    profiles,
    retentionDays,
    retainedSessionDirectories,
    status: "ready",
    candidates,
  };
}

const publicInventory = (inventory) => ({
  blockers: inventory.blockers,
  cutoffMs: inventory.cutoffMs,
  preview: inventory.preview,
  profiles: inventory.profiles,
  retentionDays: inventory.retentionDays,
  status: inventory.status,
});

const runSecureUnlink = (candidate) =>
  new Promise((resolve) => {
    const child = spawn(
      "python3",
      [
        secureUnlinkScript,
        candidate.homeDirectory,
        candidate.profileName,
        "sessions",
        candidate.relativePath,
        candidate.boundaries.home.device,
        candidate.boundaries.home.inode,
        candidate.boundaries.profile.device,
        candidate.boundaries.profile.inode,
        candidate.boundaries.sessions.device,
        candidate.boundaries.sessions.inode,
        candidate.fingerprint.device,
        candidate.fingerprint.inode,
        candidate.fingerprint.mtimeNs,
        candidate.fingerprint.size,
        "session-prune-v1",
      ],
      { stdio: ["ignore", "ignore", "ignore"] },
    );
    child.on("error", () => resolve(false));
    child.on("close", (exitCode) => resolve(exitCode === 0));
  });

export async function cleanupConfirmed({
  confirmation,
  cutoffMs,
  homeDirectory,
  openPathsProvider = readOpenPaths,
  preview,
  retentionDays,
  scope,
} = {}) {
  if (
    !retentionIsValid(retentionDays) ||
    !Number.isSafeInteger(cutoffMs) ||
    scope !== scopeConfirmation(retentionDays) ||
    confirmation !== FINAL_CONFIRMATION
  ) {
    return { status: "cancelled" };
  }
  const inventory = await createInventory({
    cutoffMs,
    homeDirectory,
    openPathsProvider,
    retentionDays,
  });
  if (inventory.status !== "ready") {
    return { inventory: publicInventory(inventory), status: "blocked" };
  }
  if (inventory.preview !== preview) {
    return { inventory: publicInventory(inventory), status: "stale-preview" };
  }
  let deletedFiles = 0;
  let deletedBytes = 0;
  for (const candidate of inventory.candidates) {
    let currentOpenPaths;
    try {
      currentOpenPaths = await openPathsProvider();
    } catch {
      return {
        deletedBytes,
        deletedFiles,
        inventory: publicInventory(inventory),
        status: deletedFiles ? "partial" : "blocked",
      };
    }
    if (
      !(currentOpenPaths instanceof Set) ||
      isOpen(candidate.absolutePath, currentOpenPaths)
    ) {
      return {
        deletedBytes,
        deletedFiles,
        inventory: publicInventory(inventory),
        status: deletedFiles ? "partial" : "stale-preview",
      };
    }
    if (!(await runSecureUnlink(candidate))) {
      return {
        deletedBytes,
        deletedFiles,
        inventory: publicInventory(inventory),
        status: deletedFiles ? "partial" : "stale-preview",
      };
    }
    deletedFiles += 1;
    deletedBytes += Number(candidate.fingerprint.size);
  }
  return {
    deletedBytes,
    deletedFiles,
    retainedSessionDirectories: inventory.retainedSessionDirectories,
    status: "removed",
  };
}

const parseArguments = (args) => {
  const [command, ...remaining] = args;
  const options = {};
  for (let index = 0; index < remaining.length; index += 2) {
    const name = remaining[index];
    const value = remaining[index + 1];
    if (!name?.startsWith("--") || value === undefined || options[name]) {
      throw new Error("invalid arguments");
    }
    options[name] = value;
  }
  return { command, options };
};

const requiredOption = (options, name) => {
  const value = options[name];
  if (!value) throw new Error("invalid arguments");
  return value;
};

const parseIntegerOption = (options, name) => {
  const raw = requiredOption(options, name);
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) {
    throw new Error("invalid arguments");
  }
  return value;
};

const requireOnlyOptions = (options, allowed) => {
  if (Object.keys(options).some((option) => !allowed.includes(option))) {
    throw new Error("invalid arguments");
  }
};

const run = async () => {
  try {
    const { command, options } = parseArguments(process.argv.slice(2));
    if (command === "inventory") {
      requireOnlyOptions(options, ["--retention-days", "--cutoff-ms"]);
      const inventory = await createInventory({
        cutoffMs:
          options["--cutoff-ms"] === undefined
            ? undefined
            : parseIntegerOption(options, "--cutoff-ms"),
        retentionDays: parseIntegerOption(options, "--retention-days"),
      });
      process.stdout.write(`${JSON.stringify(publicInventory(inventory))}\n`);
      process.exitCode = inventory.status === "ready" ? 0 : 1;
      return;
    }
    if (command === "cleanup-confirmed") {
      requireOnlyOptions(options, [
        "--confirmation",
        "--cutoff-ms",
        "--preview",
        "--retention-days",
        "--scope",
      ]);
      const result = await cleanupConfirmed({
        confirmation: requiredOption(options, "--confirmation"),
        cutoffMs: parseIntegerOption(options, "--cutoff-ms"),
        preview: requiredOption(options, "--preview"),
        retentionDays: parseIntegerOption(options, "--retention-days"),
        scope: requiredOption(options, "--scope"),
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exitCode = result.status === "removed" ? 0 : 1;
      return;
    }
    throw new Error("unknown command");
  } catch {
    process.stderr.write("cleanup-sessions helper rejected the request\n");
    process.exitCode = 1;
  }
};

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await run();
}
