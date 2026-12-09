#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { lstat, link, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { androidAdapter } from "./android.mjs";
import { iosAdapter } from "./ios.mjs";
import { checkpoints, recordDemo, sessionOptions } from "./lifecycle.mjs";
import { command } from "./native-process.mjs";

async function run(config) {
  const { platform, device, app, adbPort, output } = config;
  if (
    !["android", "ios"].includes(platform) ||
    !/^[\w-]+(?:\.[\w-]+)+$/.test(app ?? "")
  ) {
    throw new Error(
      "Specify a native platform and the intended app's package or bundle ID.",
    );
  }
  const options = sessionOptions(config);
  const matchers = checkpoints(
    config,
    platform === "ios" ? ["text"] : ["id", "text"],
  );
  const destination =
    output ??
    path.join(
      homedir(),
      "Downloads",
      `record-demo-${platform}-${randomUUID()}.mp4`,
    );
  if (!path.isAbsolute(destination) || !destination.endsWith(".mp4")) {
    throw new Error("The output must be an absolute path to an MP4 file.");
  }
  const existing = await lstat(destination).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (existing) throw new Error("The requested output already exists.");

  const scratch = await mkdtemp(
    path.join(path.dirname(destination), ".record-demo-"),
  );
  const cancel = new AbortController();
  const scope = new AbortController();
  const interrupt = () => cancel.abort();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const media = path.join(scratch, "native-media");
    const source = fileURLToPath(
      new URL("./native-media.swift", import.meta.url),
    );
    await command("xcrun", ["swiftc", "-O", source, "-o", media], {
      timeout: 90_000,
    });
    const video = path.join(scratch, "capture.mp4");
    const config = { device, app, adbPort, matchers, video, media, scope };
    const adapter =
      platform === "android"
        ? await androidAdapter(config)
        : iosAdapter(config);

    return await recordDemo({
      options,
      observe: adapter.observe,
      start: adapter.start,
      health: adapter.health,
      cancel: cancel.signal,
      scope: scope.signal,
      state: (phase) => process.stdout.write(`${JSON.stringify({ phase })}\n`),
      async finish(keep) {
        if (!(await adapter.finish(keep))) return undefined;
        await command(media, ["decode", video], { timeout: 12_000 });
        if (scope.signal.aborted) return undefined;
        // Publish atomically to an absent path. A concurrent writer wins
        // rather than having their file replaced.
        await link(video, destination);
        return { path: destination };
      },
    });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await rm(scratch, { recursive: true, force: true });
  }
}

try {
  if (process.argv.length !== 3)
    throw new Error("Usage: node native.mjs <session-config.json>");
  const config = JSON.parse(await readFile(process.argv[2], "utf8"));
  const result = await run(config);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.outcome === "error") process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
