import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { command, terminate, watch, within } from "./native-process.mjs";

const foregroundPredicate =
  'process == "SpringBoard" AND (eventMessage BEGINSWITH "Front display did change:" OR (eventMessage BEGINSWITH "Presentable " AND eventMessage CONTAINS " as banner:"))';

export function iosFrontDisplay(line) {
  // Ignore the log command's predicate banner and read only actual events.
  const event = line.match(/(?:^|\]\s+)Front display did change:\s+(.*)$/);
  if (!event) return undefined;
  // SpringBoard also reports a nil or redacted front display. Neither proves
  // that the intended app is visible.
  return event[1].match(/^<SBApplication: [^;>]+;\s*([\w.-]+)>$/)?.[1] ?? null;
}

export function iosBanner(line) {
  const event = line.match(
    /(?:^|\]\s+)Presentable (will appear|did appear|did disappear) as banner:\s+<[^:>]+:\s*([^;>]+)/,
  );
  if (!event) return undefined;
  return { id: event[2], showing: event[1] !== "did disappear" };
}

export function iosAdapter({ device, app, matchers, video, media, scope }) {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(device)) {
    throw new Error("Specify the selected iOS simulator UDID.");
  }
  const simctl = (args, options) =>
    command("xcrun", ["simctl", ...args], options);
  const labels = [matchers.start, matchers.success, ...matchers.failures].map(
    ({ text }) => text,
  );
  const screenshot = path.join(path.dirname(video), "checkpoint.png");
  let currentApp;
  let queuedEvents = [];
  const banners = new Set();
  let monitor;
  let recorder;
  let exited = false;
  let guardActive = false;
  let cleaningUp = false;

  function frontDisplay(line) {
    const value = iosFrontDisplay(line);
    if (value !== undefined) currentApp = value;
    const banner = iosBanner(line);
    if (banner?.showing) banners.add(banner.id);
    else if (banner) banners.delete(banner.id);
    if (guardActive && (currentApp !== app || banners.size)) scope.abort();
  }

  return {
    async observe(signal) {
      if (!monitor) {
        monitor = watch(
          "xcrun",
          [
            "simctl",
            "spawn",
            device,
            "log",
            "stream",
            "--level",
            "info",
            "--style",
            "compact",
            "--predicate",
            foregroundPredicate,
          ],
          (line) =>
            queuedEvents ? queuedEvents.push(line) : frontDisplay(line),
        );
        void monitor.done.then(() => {
          if (!cleaningUp) scope.abort();
        });
        const history = await simctl(
          [
            "spawn",
            device,
            "log",
            "show",
            "--last",
            "10m",
            "--info",
            "--style",
            "compact",
            "--predicate",
            foregroundPredicate,
          ],
          { signal },
        );
        history.toString().split("\n").forEach(frontDisplay);
        queuedEvents.forEach(frontDisplay);
        queuedEvents = undefined;
      }
      if (currentApp !== app) return { valid: !guardActive };
      if (banners.size) return { valid: !guardActive };
      let image;
      try {
        await simctl(
          [
            "io",
            device,
            "screenshot",
            "--type=png",
            "--display=internal",
            screenshot,
          ],
          { timeout: 4_000, signal },
        );
        image = await readFile(screenshot, { signal });
      } finally {
        await rm(screenshot, { force: true });
      }
      const result = await command(media, ["ocr", ...labels], {
        input: image,
        timeout: 5_000,
        signal,
      });
      const [start, success, ...failures] = JSON.parse(result.toString());
      return {
        valid: currentApp === app,
        start,
        success,
        failure: failures.includes(true),
      };
    },
    async start(signal) {
      if (signal.aborted) return;
      guardActive = true;
      if (currentApp !== app || banners.size || scope.signal.aborted) {
        scope.abort();
        return;
      }
      let ready;
      const announced = new Promise((resolve) => {
        ready = resolve;
      });
      recorder = watch(
        "xcrun",
        [
          "simctl",
          "io",
          device,
          "recordVideo",
          "--codec=h264",
          "--display=internal",
          video,
        ],
        (line) => {
          if (line.includes("Recording started")) ready(true);
        },
      );
      void recorder.done.then(() => {
        exited = true;
        ready(false);
      });
      if (!(await within(announced, 8_000))) {
        throw new Error("iOS video recording did not start.");
      }
    },
    health: () => !exited,
    async finish(keep) {
      try {
        if (!recorder) return false;
        const finalized = await terminate(recorder);
        return keep && finalized && currentApp === app && !scope.signal.aborted;
      } finally {
        cleaningUp = true;
        if (monitor) await terminate(monitor, "SIGTERM");
      }
    },
  };
}
