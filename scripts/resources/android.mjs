import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import timers from "node:timers/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  AbsolutePathSchema,
  AndroidConfigurationSchema,
  AndroidLocatorSchema,
  ContextSchema,
  PlanSchema,
} from "./schema.mjs";
import { artifactPath } from "./store.mjs";

const execute = promisify(execFile);
const ownerFile = "android-owner.json";
export const localADB = Object.freeze({ host: "localhost", port: 5037 });
const sdkTools = {
  avdmanager: "cmdline-tools/latest/bin/avdmanager",
  emulator: "emulator/emulator",
  adb: "platform-tools/adb",
};
const adbEnvironment = [
  "ADB_SERVER_SOCKET",
  "ANDROID_ADB_SERVER_ADDRESS",
  "ANDROID_ADB_SERVER_PORT",
  "ANDROID_SERIAL",
];

export function mountPoints(output, platform) {
  if (!["darwin", "linux"].includes(platform))
    throw new Error("Android mount inventory is unavailable on this host");
  const mounts = output
    .trimEnd()
    .split("\n")
    .map((line) => {
      const target =
        platform === "linux"
          ? line
              .split(" ", 6)[4]
              ?.replace(/\\([0-7]{3})/g, (_, code) =>
                String.fromCharCode(Number.parseInt(code, 8)),
              )
          : line.match(/ on (\/.*) \([^)]*\)$/)?.[1];
      if (!target || !path.isAbsolute(target))
        throw new Error("Android mount inventory is incomplete");
      return target;
    });
  if (!mounts.includes("/"))
    throw new Error("Android mount inventory is incomplete");
  return mounts;
}

async function directory(target) {
  try {
    const stat = await lstat(target);
    if (!stat.isDirectory() || (await realpath(target)) !== target)
      throw new Error("Unsafe Android resource directory");
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function readRegularFile(target) {
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > 16384)
      throw new Error("Unsafe Android resource metadata");
    const buffer = Buffer.alloc(16385);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length);
    if (bytesRead !== metadata.size)
      throw new Error("Android resource metadata changed");
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

function artifactDirectory({ workspace, plan }, artifact) {
  if (artifact !== undefined) return AbsolutePathSchema.parse(artifact);
  return path.dirname(
    artifactPath(AbsolutePathSchema.parse(workspace), PlanSchema.parse(plan)),
  );
}

function resourcePaths(entry, context, storeArtifact) {
  const artifact = artifactDirectory(context, storeArtifact);
  const id = ContextSchema.shape.executionId.parse(entry.id);
  const { name } = AndroidLocatorSchema.parse(entry.locator);
  const root = path.join(artifact, `android-${id}`);
  const home = path.join(root, "avd");
  const data = path.join(home, `${name}.avd`);
  return { workspace: context.workspace, artifact, root, home, data };
}

function isAndroidTestClient(line, serial) {
  const adb = line.match(
    /(?:^|[\s/])adb\s+(.*?)(?<!\S)(?:shell|exec-(?:in|out))(?=\s)(.*)/,
  );
  if (adb && /\b(?:am|cmd\s+activity)\s+instrument\b/.test(adb[2])) {
    const hostOptions = adb[1];
    // ADB gives the transport ID precedence over an explicit serial.
    if (/(?:^|\s)-t/.test(hostOptions)) return true;
    const selections = [
      ...hostOptions.matchAll(/(?:^|\s)-s(?:\s+(\S+)|(\S+)|$)/g),
    ];
    const selected =
      selections.length === 1
        ? (selections[0][1] ?? selections[0][2] ?? "")
        : "";
    // Without a proven explicit serial the client can inherit ANDROID_SERIAL
    // or let ADB select the sole connected device.
    return selected === serial || !/^[\w\[][\w.:%\[\]-]*$/.test(selected);
  }
  return /(?:^|[\s/])(?:maestro|detox|appium)(?=$|[\s/])/i.test(line);
}

function androidBusy() {
  return Object.assign(
    new Error("Recorded Android emulator is used by an active test"),
    { code: "DEVICE_BUSY" },
  );
}

function idleGuestCommand(name, command) {
  // Keep the activity dump in the guest. Android only prints the active
  // instrumentation section when the Activity Manager has an active test.
  return [
    `[ "$(getprop ro.boot.qemu.avd_name)" = '${name}' ] || exit 1`,
    `summary=$({ dumpsys -t 4 activity processes 2>&1; printf '\\nworkflow-dump-exit:%s\\n' "$?"; } |
      grep -Eo '^ACTIVITY MANAGER RUNNING PROCESSES \\(dumpsys activity processes\\)$|^[[:space:]]*Active instrumentation:[[:space:]]*$|DUMP TIMEOUT|DUMP FAILED|Permission Denial|Exception occurred while dumping|^workflow-dump-exit:[0-9]+$') || exit 1`,
    `case "$summary" in *'workflow-dump-exit:0') ;; *) exit 1;; esac`,
    `case "$summary" in *'DUMP TIMEOUT'*|*'DUMP FAILED'*|*'Permission Denial'*|*'Exception occurred while dumping'*) exit 1;; esac`,
    `case "$summary" in *'ACTIVITY MANAGER RUNNING PROCESSES (dumpsys activity processes)'*) ;; *) exit 1;; esac`,
    `case "$summary" in *'Active instrumentation:'*) echo busy; exit 0;; esac`,
    command,
  ].join("\n");
}

function androidGuestUnverified(status) {
  return (
    status.running &&
    (!status.serial || !status.transportId || !status.shutdownVerified)
  );
}

export function verifyAndroidAvailability(
  status,
  { expectRunning = false } = {},
) {
  if ((expectRunning && !status.running) || androidGuestUnverified(status))
    throw Object.assign(
      new Error("Cannot verify availability of the running Android emulator"),
      { code: "DEVICE_UNAVAILABLE" },
    );
}

export function verifyAndroidShutdown(status) {
  if (androidGuestUnverified(status))
    throw new Error(
      "Cannot verify the running Android emulator identity for safe shutdown",
    );
}

function proof(entry, { workspace, plan }) {
  return {
    workspace,
    plan,
    ...entry.ownership,
    provider: entry.provider,
    locator: entry.locator,
  };
}

function launch(command, args, options) {
  const child = spawn(command, args, {
    ...options,
    detached: true,
    stdio: "ignore",
  });
  let failed = false;
  child.on("error", () => {
    failed = true;
  });
  child.unref();
  return () => failed || child.exitCode !== null || child.signalCode !== null;
}

export class AndroidProvider {
  constructor({
    run = execute,
    start = launch,
    environment = process.env,
    bootTimeout = 180_000,
  } = {}) {
    this.run = run;
    this.start = start;
    this.environment = environment;
    this.bootTimeout = bootTimeout;
  }

  async identity() {
    const { ANDROID_HOME, ANDROID_SDK_ROOT } = this.environment;
    const sdk =
      ANDROID_HOME ??
      ANDROID_SDK_ROOT ??
      (process.platform === "darwin"
        ? path.join(os.homedir(), "Library/Android/sdk")
        : path.join(os.homedir(), "Android/Sdk"));
    try {
      const sdkRoot = await realpath(AbsolutePathSchema.parse(sdk));
      await Promise.all(
        Object.values(sdkTools).map((tool) =>
          access(path.join(sdkRoot, tool), constants.X_OK),
        ),
      );
      return { type: "android", sdkRoot };
    } catch {
      throw new Error(
        "Android SDK tools are unavailable; check ANDROID_HOME and installed SDK tools",
      );
    }
  }

  async verifyIdentity(provider) {
    if (
      provider.type !== "android" ||
      (await this.identity()).sdkRoot !== provider.sdkRoot
    )
      throw new Error("Android SDK changed; inspect the original provider");
  }

  env(provider, home) {
    const env = {
      ...this.environment,
      ANDROID_HOME: provider.sdkRoot,
      ANDROID_SDK_ROOT: provider.sdkRoot,
    };
    for (const key of adbEnvironment) delete env[key];
    if (home) {
      delete env.ANDROID_SDK_HOME;
      delete env.ANDROID_PREFS_ROOT;
      env.ANDROID_USER_HOME = home;
      env.ANDROID_EMULATOR_HOME = home;
      env.ANDROID_AVD_HOME = home;
    }
    return env;
  }

  async command(provider, tool, args, home) {
    const selector =
      tool === "adb" ? ["-H", localADB.host, "-P", String(localADB.port)] : [];
    try {
      const { stdout } = await this.run(
        "rtk",
        [
          "proxy",
          path.join(provider.sdkRoot, sdkTools[tool]),
          ...selector,
          ...args,
        ],
        {
          env: this.env(provider, home),
          timeout: tool === "adb" ? 8000 : 30_000,
          maxBuffer: 1024 * 1024,
        },
      );
      return stdout.trim();
    } catch {
      throw new Error(
        `Android ${tool} operation failed; resource state is unverified`,
      );
    }
  }

  async mountedPaths() {
    try {
      const output =
        process.platform === "linux"
          ? await readFile("/proc/self/mountinfo", "utf8")
          : (
              await this.run("rtk", ["proxy", "/sbin/mount"], {
                encoding: "utf8",
                timeout: 8000,
                maxBuffer: 1024 * 1024,
              })
            ).stdout;
      return mountPoints(output, process.platform);
    } catch {
      throw new Error("Cannot establish Android AVD mount boundaries");
    }
  }

  async verifyMounts({ workspace, artifact, root }) {
    const mounts = await this.mountedPaths();
    if (!artifact.startsWith(workspace + path.sep))
      throw new Error("Android AVD artifact is outside the source workspace");
    const privatePaths = new Set([workspace, root]);
    for (
      let directory = artifact;
      directory !== workspace;
      directory = path.dirname(directory)
    )
      privatePaths.add(directory);
    if (
      mounts.some(
        (mounted) =>
          privatePaths.has(mounted) ||
          (root && mounted.startsWith(root + path.sep)),
      )
    )
      throw new Error(
        "Android AVD storage crosses a mount boundary; data was retained",
      );
  }

  async validateConfiguration(configuration, provider, context, artifact) {
    const { deviceProfile, systemImage } =
      AndroidConfigurationSchema.parse(configuration);
    await this.verifyMounts({
      workspace: context.workspace,
      artifact: artifactDirectory(context, artifact),
    });
    const packagePath = path.join(
      provider.sdkRoot,
      ...systemImage.split(";"),
      "package.xml",
    );
    await access(packagePath, constants.R_OK).catch(() => {
      throw new Error("Requested Android system image is not installed");
    });
    const devices = await this.command(provider, "avdmanager", [
      "list",
      "device",
      "-c",
    ]);
    if (!devices.split(/\r?\n/).some((line) => line.trim() === deviceProfile))
      throw new Error("Requested Android device profile is not installed");
  }

  async create(entry, context, storeArtifact) {
    const paths = resourcePaths(entry, context, storeArtifact);
    const { artifact, root, home, data } = paths;
    if (!(await directory(artifact)))
      throw new Error("Missing Android task artifact");
    await this.verifyMounts(paths);
    await mkdir(root, { mode: 0o700 });
    const handle = await open(path.join(root, ownerFile), "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(proof(entry, context)), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await mkdir(home, { mode: 0o700 });
    const { name, deviceProfile, systemImage } = entry.locator;
    await this.command(
      entry.provider,
      "avdmanager",
      [
        "create",
        "avd",
        "-n",
        name,
        "-k",
        systemImage,
        "-d",
        deviceProfile,
        "-p",
        data,
      ],
      home,
    );
    const status = await this.verify(entry, context, storeArtifact);
    if (!status.configured)
      throw new Error(
        "Android AVD creation was incomplete; reconcile its ownership evidence",
      );
  }

  async storage(entry, context, storeArtifact) {
    const paths = resourcePaths(entry, context, storeArtifact);
    const { artifact, root, home, data } = paths;
    if (!(await directory(artifact)))
      throw new Error("Missing Android task artifact");
    await this.verifyMounts(paths);
    if (!(await directory(root))) return { ...paths, present: false };
    const actual = await readRegularFile(path.join(root, ownerFile))
      .then(JSON.parse)
      .catch(() => null);
    if (!isDeepStrictEqual(actual, proof(entry, context)))
      throw new Error("Missing or mismatched Android AVD ownership proof");
    if (!(await directory(home))) return { ...paths, present: false };
    if (!(await directory(data)))
      return { ...paths, present: true, configured: false };
    const config = await readRegularFile(path.join(data, "config.ini")).catch(
      (error) => {
        if (error.code === "ENOENT") return "";
        throw error;
      },
    );
    const index = await readRegularFile(
      path.join(home, `${entry.locator.name}.ini`),
    ).catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    if (!config || !index)
      return { ...paths, present: true, configured: false };
    const imagePath = entry.locator.systemImage.replaceAll(";", "/") + "/";
    if (
      !index.split(/\r?\n/).includes(`path=${data}`) ||
      !config.split(/\r?\n/).includes(`image.sysdir.1=${imagePath}`) ||
      !config
        .split(/\r?\n/)
        .includes(`hw.device.name=${entry.locator.deviceProfile}`)
    )
      throw new Error("Recorded Android AVD configuration changed");
    return { ...paths, present: true, configured: true };
  }

  async runtime(entry, { data }) {
    const { stdout } = await this.run(
      "rtk",
      ["proxy", "ps", "-axww", "-o", "command="],
      {
        timeout: 8000,
        maxBuffer: 8 * 1024 * 1024,
      },
    ).catch((error) => {
      if (
        error.code === "EPERM" ||
        error.code === "EACCES" ||
        /^rtk: Failed to execute command: ps: (?:Operation not permitted|Permission denied)(?: \(os error (?:1|13)\))?\r?$/m.test(
          error.stderr ?? "",
        )
      ) {
        throw Object.assign(
          new Error(
            "Android host process inspection was denied. Retry the resource command with approved host process access.",
          ),
          { code: "ANDROID_PROCESS_INSPECTION_DENIED" },
        );
      }
      throw new Error("Cannot establish Android emulator availability");
    });
    const processes = stdout.split("\n");
    const { name } = entry.locator;
    const namesAVD = (line) =>
      `${line} `.includes(` -avd ${name} `) ||
      `${line} `.includes(` @${name} `);
    const usesData = (line) => `${line} `.includes(` -datadir ${data} `);
    const nativeProcesses = processes.filter(
      (line) =>
        /(?:^|\/)qemu-system-[^\s]+\s/.test(line) &&
        (namesAVD(line) || usesData(line)),
    );
    const pendingProcess = processes.some(
      (line) => namesAVD(line) || usesData(line),
    );
    if (!pendingProcess) return { booted: false, running: false };
    if (nativeProcesses.length > 1)
      throw new Error("Multiple processes claim the recorded Android AVD");

    // Process evidence still shows a running candidate if ADB cannot list it.
    const devices = await this.command(entry.provider, "adb", [
      "devices",
      "-l",
    ]).catch(() => "");
    const serials = await Promise.all(
      devices.split(/\r?\n/).map(async (line) => {
        const match = line.match(/^(emulator-\d{4,5})\s+(\S+)/);
        if (!match) return null;
        const [, serial, state] = match;
        const transportId = line.match(
          /(?:^|\s)transport_id:([1-9]\d*)(?:\s|$)/,
        )?.[1];
        const nativeName = await this.command(entry.provider, "adb", [
          "-s",
          serial,
          "emu",
          "avd",
          "name",
        ]).catch(() => "");
        return nativeName.replaceAll("\r", "") === `${name}\nOK`
          ? { serial, state, transportId }
          : null;
      }),
    );
    const matches = serials.filter(Boolean);
    if (matches.length > 1)
      throw new Error("Multiple Android emulators report the same AVD");
    if (
      !nativeProcesses.some((line) => namesAVD(line) && usesData(line)) ||
      !matches.length
    )
      return { booted: false, running: true };
    const [{ serial, state, transportId }] = matches;
    if (processes.some((line) => isAndroidTestClient(line, serial)))
      throw androidBusy();
    const guest =
      state === "device" && transportId
        ? await this.command(entry.provider, "adb", [
            "-t",
            transportId,
            "shell",
            idleGuestCommand(
              name,
              "echo verified && getprop sys.boot_completed",
            ),
          ]).catch(() => "")
        : "";
    const [identity, completion] = guest.split(/\r?\n/);
    if (identity === "busy") throw androidBusy();
    const shutdownVerified = identity === "verified";
    return {
      booted: shutdownVerified && completion === "1",
      running: true,
      serial,
      transportId,
      shutdownVerified,
    };
  }

  async verify(entry, context, artifact) {
    await this.verifyIdentity(entry.provider);
    const storage = await this.storage(entry, context, artifact);
    const runtime = await this.runtime(entry, storage);
    if (!storage.present && runtime.running)
      throw new Error("Android emulator is running without its recorded data");
    if (!storage.present) return { state: "absent" };
    return { state: "present", configured: storage.configured, ...runtime };
  }

  async boot(entry, context, { expectRunning = false, artifact } = {}) {
    const current = await this.verify(entry, context, artifact);
    verifyAndroidAvailability(current, { expectRunning });
    if (!current.configured)
      throw new Error(
        "Android AVD is incomplete; reconcile its ownership evidence",
      );
    if (current.booted) return current.serial;
    const { home, data } = resourcePaths(entry, context, artifact);
    const stopped = current.running
      ? () => false
      : this.start(
          "rtk",
          [
            "proxy",
            path.join(entry.provider.sdkRoot, sdkTools.emulator),
            "-avd",
            entry.locator.name,
            "-datadir",
            data,
            "-no-window",
            "-no-audio",
            "-no-boot-anim",
            "-no-snapshot",
          ],
          { env: this.env(entry.provider, home) },
        );
    const deadline = performance.now() + this.bootTimeout;
    while (performance.now() < deadline) {
      if (stopped())
        throw new Error(
          "Android emulator stopped before boot; AVD ownership was retained",
        );
      const status = await this.runtime(entry, { data });
      if (current.running)
        verifyAndroidAvailability(status, { expectRunning: true });
      if (status.booted) return status.serial;
      await timers.setTimeout(1000);
    }
    const timeout = new Error(
      "Android emulator boot timed out; AVD ownership was retained",
    );
    if (current.running) timeout.code = "DEVICE_UNAVAILABLE";
    throw timeout;
  }

  async remove(entry, context, artifact) {
    const status = await this.verify(entry, context, artifact);
    if (status.state === "absent") return;
    verifyAndroidShutdown(status);
    const { home, data } = resourcePaths(entry, context, artifact);
    if (status.running) {
      // Recheck identity and instrumentation in the guest immediately before poweroff.
      const shutdown = await this.command(entry.provider, "adb", [
        "-t",
        status.transportId,
        "shell",
        idleGuestCommand(entry.locator.name, "reboot -p"),
      ]).catch(() => {
        // ADB may disconnect before reporting the result of a guest shutdown.
      });
      if (shutdown === "busy") throw androidBusy();
      const deadline = performance.now() + 15_000;
      while ((await this.runtime(entry, { data })).running) {
        if (performance.now() >= deadline)
          throw new Error(
            "Android emulator did not stop; AVD data was retained",
          );
        await timers.setTimeout(250);
      }
    }
    await this.storage(entry, context, artifact);
    // Keep the proof beside the native data so interrupted removal can retry.
    await rm(home, { recursive: true, force: true });
  }
}
