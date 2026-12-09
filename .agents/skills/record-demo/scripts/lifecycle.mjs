const SECOND = 1000;

export function sessionOptions(options = {}) {
  function duration(key, fallback) {
    const value = options[key] ?? fallback;
    if (!Number.isInteger(value) || value < 1 || value > fallback) {
      throw new Error(`${key} must be an integer from 1 to ${fallback}`);
    }
    return value * SECOND;
  }
  return {
    armMs: duration("armSeconds", 300),
    captureMs: duration("captureSeconds", 180),
    holdMs: 2 * SECOND,
    intervalMs: 300,
  };
}

export function checkpoints(input, kinds) {
  function parse(value) {
    const split = typeof value === "string" ? value.indexOf(":") : -1;
    const kind = split < 0 ? "" : value.slice(0, split);
    const text = split < 0 ? "" : value.slice(split + 1).trim();
    if (!kinds.includes(kind) || !text || text.length > 500) {
      throw new Error(
        `Use a nonempty checkpoint prefixed by ${kinds.join(" or ")} followed by a colon`,
      );
    }
    return { kind, text };
  }
  if (input.failures !== undefined && !Array.isArray(input.failures)) {
    throw new Error("failures must be an array of checkpoints");
  }
  return {
    start: parse(input.start),
    success: parse(input.success),
    failures: (input.failures ?? []).map(parse),
  };
}

export function sleep(ms, signal) {
  return new Promise((resolve) => {
    function complete() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", complete);
      resolve();
    }
    const timer = setTimeout(complete, ms);
    if (signal?.aborted) complete();
    else signal?.addEventListener("abort", complete, { once: true });
  });
}

// Adapters return only checkpoint booleans. Unexpected observation errors
// invalidate the recording because the selected surface cannot be verified.
export async function recordDemo({
  options,
  observe,
  start,
  finish,
  state = () => {},
  now = () => performance.now(),
  wait = sleep,
  cancel = new AbortController().signal,
  scope = new AbortController().signal,
  health = () => true,
}) {
  let started = false;
  let deadline = now() + options.armMs;
  let timeout = "start-timeout";
  let result = { outcome: "incomplete", reason: "start-timeout" };
  let terminal;
  let keep = false;

  function checkBoundary() {
    if (scope.aborted) return "target-lost";
    if (cancel.aborted) return "cancelled";
    return undefined;
  }

  async function runStep(operation) {
    const controller = new AbortController();
    const stop = checkBoundary();
    if (stop) return { stop };
    if (now() >= deadline) return { stop: timeout };
    let timer;
    let interrupt;
    const deadlineOrInterrupt = new Promise((resolve) => {
      interrupt = () => resolve({ stop: checkBoundary() });
      scope.addEventListener("abort", interrupt, { once: true });
      cancel.addEventListener("abort", interrupt, { once: true });
      timer = setTimeout(
        () => resolve({ stop: timeout }),
        Math.ceil(deadline - now()),
      );
    });
    const work = Promise.resolve()
      .then(() => operation(controller.signal))
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    const step = await Promise.race([deadlineOrInterrupt, work]);
    clearTimeout(timer);
    scope.removeEventListener("abort", interrupt);
    cancel.removeEventListener("abort", interrupt);
    const reason =
      checkBoundary() ?? step.stop ?? (now() >= deadline ? timeout : undefined);
    if (reason) {
      controller.abort();
      return { stop: reason };
    }
    return step;
  }

  function stop(reason) {
    if (started && reason !== "target-lost" && !health()) {
      result = { outcome: "error", reason: "capture-error" };
      return;
    }
    keep = started && reason !== "target-lost";
    result =
      reason === timeout && terminal
        ? terminal
        : { outcome: "incomplete", reason };
  }

  try {
    state("armed");
    while (true) {
      const boundary = checkBoundary();
      if (boundary) {
        stop(boundary);
        break;
      }
      if (started && !health()) {
        result = { outcome: "error", reason: "capture-error" };
        break;
      }

      if (now() >= deadline) {
        stop(timeout);
        break;
      }

      const observation = await runStep(observe);
      if (observation.stop || !observation.value?.valid) {
        stop(observation.stop ?? "target-lost");
        break;
      }
      const screen = observation.value;

      if (!started && screen.start) {
        state("starting");
        deadline = now() + options.captureMs;
        timeout = "capture-timeout";
        const startup = await runStep(start);
        if (startup.stop) {
          stop(startup.stop);
          break;
        }
        if (Object.hasOwn(startup, "error")) throw startup.error;
        started = true;
        state("recording");
        // Only observations made after the recorder is ready can prove a result.
        continue;
      }

      if (started && !terminal && (screen.success || screen.failure)) {
        terminal = screen.failure
          ? { outcome: "failed", reason: "failure-checkpoint" }
          : { outcome: "succeeded", reason: "success-checkpoint" };
        deadline = Math.min(deadline, now() + options.holdMs);
      }

      const pause = await runStep((signal) =>
        wait(
          Math.min(options.intervalMs, Math.max(0, deadline - now())),
          signal,
        ),
      );
      if (pause.stop) {
        stop(pause.stop);
        break;
      }
    }
  } catch {
    result = { outcome: "error", reason: "capture-error" };
  }

  try {
    if (started) state("finalizing");
    const artifact = await finish(keep && !scope.aborted);
    if (scope.aborted) return { outcome: "incomplete", reason: "target-lost" };
    if (keep && !artifact) return { outcome: "error", reason: "invalid-video" };
    return artifact ? { ...result, ...artifact } : result;
  } catch {
    return scope.aborted
      ? { outcome: "incomplete", reason: "target-lost" }
      : { outcome: "error", reason: "finalize-error" };
  }
}
