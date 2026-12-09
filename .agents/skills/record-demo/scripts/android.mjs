import { randomUUID } from "node:crypto";
import { command, terminate, watch, within } from "./native-process.mjs";

function unescapeXml(value) {
  const entities = { amp: "&", apos: "'", gt: ">", lt: "<", quot: '"' };
  return value.replace(
    /&(#x[\da-f]+|#\d+|amp|apos|gt|lt|quot);/gi,
    (_, entity) => {
      if (entity.startsWith("#x"))
        return String.fromCodePoint(parseInt(entity.slice(2), 16));
      if (entity.startsWith("#"))
        return String.fromCodePoint(Number(entity.slice(1)));
      return entities[entity];
    },
  );
}

export function matchesAndroid(xml, app, matchers) {
  if (!xml.includes("<hierarchy ") || !xml.includes("</hierarchy>")) {
    throw new Error("Android did not return a complete UI observation.");
  }
  const nodes = Array.from(
    xml.matchAll(/<node\s+([^>]+)>/g),
    ([, attributes]) =>
      Object.fromEntries(
        Array.from(
          attributes.matchAll(/([\w-]+)="([^"]*)"/g),
          ([, key, value]) => [key, unescapeXml(value)],
        ),
      ),
  ).filter(
    (node) =>
      node.package === app &&
      node["visible-to-user"] !== "false" &&
      /^\[\d+,\d+\]\[\d+,\d+\]$/.test(node.bounds ?? ""),
  );
  const match = ({ kind, text }) =>
    nodes.some((node) =>
      kind === "id"
        ? node["resource-id"] === text
        : node.text === text || node["content-desc"] === text,
    );
  return {
    valid: true,
    start: match(matchers.start),
    success: match(matchers.success),
    failure: matchers.failures.some(match),
  };
}

export function androidFocus(output) {
  return output.match(/mCurrentFocus=Window\{[^\n]*?\bu\d+\s+([\w.]+)\//)?.[1];
}

export async function androidAdapter({
  device,
  app,
  adbPort = 5037,
  matchers,
  video,
  media,
  scope,
}) {
  if (
    !/^emulator-\d+$/.test(device) ||
    !Number.isInteger(adbPort) ||
    adbPort < 1 ||
    adbPort > 65535
  ) {
    throw new Error(
      "Specify a local Android emulator serial and valid ADB port.",
    );
  }
  const endpoint = ["-H", "127.0.0.1", "-P", String(adbPort)];
  const devices = (
    await command("adb", [...endpoint, "devices", "-l"])
  ).toString();
  const line = devices
    .split("\n")
    .find((value) => value.split(/\s+/)[0] === device);
  const transport = line?.match(/\bdevice\b.*\btransport_id:(\d+)\b/)?.[1];
  if (!transport) throw new Error("The selected emulator is not connected.");

  const prefix = [...endpoint, "-t", transport];
  const adb = (args, options) => command("adb", [...prefix, ...args], options);
  const focus = async (signal) =>
    androidFocus(
      (
        await adb(["shell", "dumpsys", "window", "displays"], {
          timeout: 3_000,
          signal,
        })
      ).toString(),
    );
  const tag = randomUUID();
  const xml = `/data/local/tmp/record-demo-${tag}.xml`;
  let recorder;
  let encoder;
  let rotation = 0;
  let exited = false;
  let monitor;
  let guardActive = false;
  let cleaningUp = false;

  function checkTransition(line) {
    const resumed = line.match(
      /(?:wm|am)_set_resumed_activity\s*(?:\(\s*\d+\))?\s*:\s*\[\d+,\s*([\w.]+)\//,
    )?.[1];
    const entering = line.match(
      /\binput_focus\b.*\[Focus entering \S+ (\S+)/,
    )?.[1];
    if (
      /\bnotification_enqueue\b.*:/.test(line) ||
      (guardActive &&
        ((resumed && resumed !== app) ||
          (entering && !entering.startsWith(`${app}/`))))
    ) {
      scope.abort();
    }
  }

  return {
    async observe(signal) {
      if (!monitor) {
        const epoch = Number(
          (await adb(["shell", "date", "+%s"], { signal })).toString().trim(),
        );
        if (!Number.isSafeInteger(epoch) || epoch < 12) return { valid: false };
        // Replay recent notification deliveries so an already-visible
        // heads-up cannot be mistaken for part of the opening checkpoint.
        const since = `${epoch - 12}.000`;
        monitor = watch(
          "adb",
          [
            ...prefix,
            "logcat",
            "-b",
            "events",
            "-v",
            "brief",
            "-T",
            since,
            "wm_set_resumed_activity:I",
            "am_set_resumed_activity:I",
            "input_focus:I",
            "notification_enqueue:I",
            "*:S",
          ],
          checkTransition,
        );
        void monitor.done.then(() => {
          if (!cleaningUp) scope.abort();
        });
        const recent = await adb(
          [
            "logcat",
            "-b",
            "events",
            "-v",
            "brief",
            "-t",
            since,
            "notification_enqueue:I",
            "*:S",
          ],
          { signal },
        );
        recent.toString().split("\n").forEach(checkTransition);
      }
      if (scope.signal.aborted) return { valid: false };
      if ((await focus(signal)) !== app) return { valid: false };
      const result = await adb(
        [
          "shell",
          `trap 'rm -f ${xml}' EXIT; trap 'exit 1' HUP INT TERM; uiautomator dump ${xml} >/dev/null && cat ${xml}`,
        ],
        { signal },
      );
      if ((await focus(signal)) !== app) return { valid: false };
      const hierarchy = result.toString();
      rotation = Number(
        hierarchy.match(/<hierarchy rotation="([0-3])"/)?.[1] ?? 0,
      );
      return matchesAndroid(hierarchy, app, matchers);
    },
    async start(signal) {
      guardActive = true;
      if ((await focus(signal)) !== app) {
        scope.abort();
        return;
      }
      const display = (
        await adb(["shell", "wm", "size"], { signal })
      ).toString();
      const sizes = [...display.matchAll(/size:\s*(\d+)x(\d+)/g)];
      if (!sizes.length)
        throw new Error("Could not determine the emulator display size.");
      const dimensions = sizes.at(-1).slice(1).map(Number);
      if (rotation % 2) dimensions.reverse();
      const scale = Math.min(1, 1280 / Math.max(...dimensions));
      const size = dimensions
        .map((value) => Math.max(2, Math.floor((value * scale) / 2) * 2))
        .join("x");
      if (signal.aborted || scope.signal.aborted) return;

      let ready;
      const announced = new Promise((resolve) => {
        ready = resolve;
      });
      encoder = watch(
        media,
        ["android-frames", video],
        (line) => {
          if (line === "Recording started") ready(true);
        },
        { input: true },
      );
      encoder.child.stdin.on("error", () => {});
      recorder = watch(
        "adb",
        [
          ...prefix,
          "shell",
          "-T",
          "exec",
          "screenrecord",
          "--output-format=frames",
          "--size",
          size,
          "-",
        ],
        () => {},
        { frames: true },
      );
      recorder.child.stdout.pipe(encoder.child.stdin);
      for (const child of [recorder, encoder]) {
        void child.done.then(() => {
          exited = true;
          ready(false);
        });
      }
      if (!(await within(announced, 8_000)))
        throw new Error("Android did not write a video frame.");
    },
    health: () => !exited,
    async finish(keep) {
      try {
        if (recorder) await terminate(recorder);
        if (!keep || !encoder) return false;
        if ((await focus().catch(() => undefined)) !== app) scope.abort();
        return !scope.signal.aborted && (await within(encoder.done, 12_000));
      } finally {
        if (encoder && !encoder.isClosed()) await terminate(encoder);
        cleaningUp = true;
        if (monitor) await terminate(monitor);
      }
    },
  };
}
