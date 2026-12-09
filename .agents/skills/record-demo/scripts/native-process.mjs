import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";

export function command(binary, args, { input, signal, timeout = 8_000 } = {}) {
  return new Promise((resolve, reject) => {
    const process = execFile(
      binary,
      args,
      {
        encoding: "buffer",
        timeout,
        signal,
        killSignal: "SIGKILL",
        maxBuffer: 24 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error)
          reject(
            new Error(
              `${binary} ${args[0] ?? ""} failed (${error.code ?? error.signal ?? "unknown"})`,
            ),
          );
        else resolve(stdout);
      },
    );
    process.stdin.on("error", () => {});
    process.stdin.end(input);
  });
}

export function watch(
  binary,
  args,
  onLine,
  { input = false, frames = false } = {},
) {
  // The parent handles terminal Ctrl+C and decides how to finalize each child.
  const child = spawn(binary, args, {
    detached: true,
    stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
  });
  let closed = false;
  const done = new Promise((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code, signal) => {
      closed = true;
      resolve(code === 0 || signal === "SIGINT");
    });
  });
  for (const stream of frames ? [child.stderr] : [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", onLine);
  }
  return { child, done, isClosed: () => closed };
}

export function within(promise, milliseconds) {
  let timer;
  const expiration = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Native capture operation timed out.")),
      milliseconds,
    );
  });
  return Promise.race([promise, expiration]).finally(() => clearTimeout(timer));
}

export async function terminate(child, signal = "SIGINT") {
  function signalGroup(kind) {
    if (!child.child.pid || child.isClosed()) return;
    try {
      process.kill(-child.child.pid, kind);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  signalGroup(signal);
  try {
    return await within(child.done, 5_000);
  } catch {
    signalGroup("SIGKILL");
    await within(child.done, 2_000).catch(() => {
      child.child.stdout?.destroy();
      child.child.stderr?.destroy();
      child.child.unref();
    });
    return false;
  }
}
