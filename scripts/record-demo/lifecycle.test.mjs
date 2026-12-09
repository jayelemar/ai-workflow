import assert from "node:assert/strict";
import test from "node:test";
import {
  matchesAndroid,
  androidFocus,
} from "../../.agents/skills/record-demo/scripts/android.mjs";
import {
  iosBanner,
  iosFrontDisplay,
} from "../../.agents/skills/record-demo/scripts/ios.mjs";
import {
  checkpoints,
  recordDemo,
  sessionOptions,
} from "../../.agents/skills/record-demo/scripts/lifecycle.mjs";

const start = { valid: true, start: true };
const waiting = { valid: true };
const success = { valid: true, success: true };
const failure = { valid: true, failure: true };

async function run(screens, behavior = {}) {
  const cancel = new AbortController();
  const scope = new AbortController();
  let time = 0;
  let cursor = 0;
  const phases = [];
  const finalizations = [];
  const result = await recordDemo({
    options: { armMs: 3, captureMs: 8, holdMs: 2, intervalMs: 1 },
    now: () => time,
    wait: async (ms) => {
      behavior.wait?.(time, ms);
      time += ms;
    },
    cancel: cancel.signal,
    scope: scope.signal,
    observe: async () => {
      behavior.observe?.({ cancel, scope, cursor });
      return screens[Math.min(cursor++, screens.length - 1)];
    },
    start: async () => {
      behavior.start?.();
    },
    finish: async (keep) => {
      finalizations.push(keep);
      return keep ? { path: "/demo.mp4" } : undefined;
    },
    state: (phase) => phases.push([phase, time]),
    health: () => behavior.health?.(cursor) ?? true,
  });
  return { result, phases, finalizations };
}

test("waits for the start, captures the result hold, and only finalizes once", async () => {
  const result = await run([waiting, start, start, success, success]);
  assert.deepEqual(result, {
    result: {
      outcome: "succeeded",
      reason: "success-checkpoint",
      path: "/demo.mp4",
    },
    phases: [
      ["armed", 0],
      ["starting", 1],
      ["recording", 1],
      ["finalizing", 4],
    ],
    finalizations: [true],
  });
});

test("captures a terminal state already visible at start and prefers failure over success", async () => {
  const { result, phases } = await run([{ ...start, ...success, ...failure }]);
  assert.deepEqual(result, {
    outcome: "failed",
    reason: "failure-checkpoint",
    path: "/demo.mp4",
  });
  assert.deepEqual(phases.at(-1), ["finalizing", 2]);
});

test("never labels a clip by a transient result seen before capture readiness", async () => {
  const { result } = await run([{ ...start, ...success }, waiting]);
  assert.deepEqual(result, {
    outcome: "incomplete",
    reason: "capture-timeout",
    path: "/demo.mp4",
  });
});

test("an in-flight observation cannot extend its arming deadline", async () => {
  let observation;
  const result = await recordDemo({
    options: { armMs: 30, captureMs: 100, holdMs: 20, intervalMs: 1 },
    observe: (signal) => {
      observation = signal;
      return new Promise(() => {});
    },
    start: () => assert.fail("Capture must not start."),
    finish: async (keep) => assert.equal(keep, false),
  });
  assert.ok(observation.aborted);
  assert.deepEqual(result, { outcome: "incomplete", reason: "start-timeout" });
});

test("cancellation and scope loss interrupt an active observation", async () => {
  for (const scopeLost of [false, true]) {
    const cancel = new AbortController();
    const scope = new AbortController();
    let observed;
    const entered = new Promise((resolve) => {
      observed = resolve;
    });
    let captureStarted = false;
    const run = recordDemo({
      options: { armMs: 1_000, captureMs: 1_000, holdMs: 20, intervalMs: 1 },
      cancel: cancel.signal,
      scope: scope.signal,
      observe: (signal) => {
        if (!captureStarted) return start;
        observed(signal);
        return new Promise(() => {});
      },
      start: async () => {
        captureStarted = true;
      },
      finish: async (keep) => (keep ? { path: "/demo.mp4" } : undefined),
    });
    const observationSignal = await entered;
    (scopeLost ? scope : cancel).abort();
    const result = await run;
    assert.ok(observationSignal.aborted);
    assert.deepEqual(
      result,
      scopeLost
        ? { outcome: "incomplete", reason: "target-lost" }
        : { outcome: "incomplete", reason: "cancelled", path: "/demo.mp4" },
    );
  }
});

test("distinguishes a missed start from a capture with no terminal screen", async () => {
  const missed = await run([waiting]);
  assert.deepEqual(missed.result, {
    outcome: "incomplete",
    reason: "start-timeout",
  });
  assert.deepEqual(missed.finalizations, [false]);
  const started = await run([start, waiting]);
  assert.deepEqual(started.result, {
    outcome: "incomplete",
    reason: "capture-timeout",
    path: "/demo.mp4",
  });
  assert.deepEqual(started.phases.at(-1), ["finalizing", 8]);
});

test("cancels with a clip only if capture already started", async () => {
  for (const abortAt of [0, 1]) {
    const { result, finalizations } = await run([start, waiting], {
      observe: ({ cancel, cursor }) => {
        if (cursor === abortAt) cancel.abort();
      },
    });
    assert.equal(result.reason, "cancelled");
    assert.deepEqual(finalizations, [abortAt > 0]);
  }
});

test("discards capture after target loss even when the success screen was seen", async () => {
  for (const observed of [{ valid: false }, success]) {
    const { result, finalizations } = await run([start, success, observed], {
      observe: ({ scope, cursor }) => {
        if (cursor === 2 && observed.valid) scope.abort();
      },
    });
    assert.deepEqual(result, { outcome: "incomplete", reason: "target-lost" });
    assert.deepEqual(finalizations, [false]);
  }
});

test("releases an unsuccessful start and reports an unexpected recorder exit", async () => {
  const failedStart = await run([start], {
    start() {
      throw new Error();
    },
  });
  const failedCapture = await run([start, success], {
    health: (cursor) => cursor < 2,
  });
  for (const { result, finalizations } of [failedStart, failedCapture]) {
    assert.deepEqual(result, { outcome: "error", reason: "capture-error" });
    assert.deepEqual(finalizations, [false]);
  }
});

test("an exit during the last result hold prevents publishing the clip", async () => {
  let healthy = true;
  const { result, finalizations } = await run([{ ...start, ...success }], {
    wait: (time, duration) => {
      if (time + duration === 2) healthy = false;
    },
    health: () => healthy,
  });
  assert.deepEqual(result, { outcome: "error", reason: "capture-error" });
  assert.deepEqual(finalizations, [false]);
});

test("bounds the arming and capture windows and validates supported checkpoints", () => {
  assert.equal(sessionOptions().armMs, 300_000);
  assert.equal(sessionOptions().captureMs, 180_000);
  assert.throws(
    () => sessionOptions({ captureSeconds: 181 }),
    /captureSeconds/,
  );
  assert.throws(
    () => checkpoints({ start: "id:x", success: "text:y" }, ["text"]),
    /checkpoint/,
  );
  assert.throws(
    () => checkpoints({ start: "text:  ", success: "text:y" }, ["text"]),
    /checkpoint/,
  );
});

test("Android checks only the intended app's exact checkpoints", () => {
  const matchers = checkpoints(
    {
      start: "id:com.example.demo:id/start",
      success: "text:Done & sent",
      failures: ["text:Failure"],
    },
    ["id", "text"],
  );
  const xml =
    '<hierarchy rotation="0">' +
    '<node package="com.example.demo" bounds="[1,2][3,4]" resource-id="com.example.demo:id/start">' +
    '<node package="com.example.demo" bounds="[1,2][3,4]" content-desc="Done &amp; sent"/>' +
    '<node package="com.other.app" bounds="[1,2][3,4]" text="Failure"/>' +
    '<node package="com.example.demo" bounds="[1,2][3,4]" visible-to-user="false" text="Failure"/>' +
    "</node></hierarchy>";
  assert.deepEqual(matchesAndroid(xml, "com.example.demo", matchers), {
    valid: true,
    start: true,
    success: true,
    failure: false,
  });
  assert.equal(
    androidFocus(
      "  mCurrentFocus=Window{c071ee0 u0 com.example.demo/.MainActivity}",
    ),
    "com.example.demo",
  );
  assert.equal(androidFocus("  mCurrentFocus=null"), undefined);
});

test("iOS distinguishes the app from a missing or unverified foreground identity", () => {
  assert.equal(
    iosFrontDisplay(
      "SpringBoard [com.apple.SpringBoard:Common] Front display did change: <SBApplication: 0x1; com.example.demo>",
    ),
    "com.example.demo",
  );
  assert.equal(
    iosFrontDisplay(
      "SpringBoard [com.apple.SpringBoard:Common] Front display did change: (null)",
    ),
    null,
  );
  assert.equal(iosFrontDisplay("SpringBoard unrelated"), undefined);
  assert.equal(
    iosFrontDisplay(
      'Filtering the log data using eventMessage CONTAINS "Front display did change:"',
    ),
    undefined,
  );
});

test("iOS keeps a detected banner active until it fully disappears", () => {
  const prefix = "SpringBoard [com.apple.BannerKit:Presenting] ";
  const notice =
    "<SBNotificationPresentableViewController: 0x1; requestIdentifier: synthetic>";
  assert.deepEqual(
    iosBanner(prefix + "Presentable will appear as banner: " + notice),
    { id: "0x1", showing: true },
  );
  assert.equal(
    iosBanner(prefix + "Presentable will disappear as banner: " + notice),
    undefined,
  );
  assert.deepEqual(
    iosBanner(prefix + "Presentable did disappear as banner: " + notice),
    { id: "0x1", showing: false },
  );
});
