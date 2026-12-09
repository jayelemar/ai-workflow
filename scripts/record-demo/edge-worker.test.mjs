import assert from "node:assert/strict";
import test from "node:test";

function gate() {
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

for (const { pause, reason } of [
  { pause: "document", reason: "cancelled" },
  { pause: "stream-id", reason: "cancelled" },
  { pause: "stream-id", reason: "target-lost" },
  { pause: "document", reason: "start-timeout" },
]) {
  test(
    `Edge reports ${reason} while arming still awaits the ${pause}`,
    { timeout: 3_000 },
    async () => {
      const entered = gate();
      const resume = gate();
      let dispatch;
      let tabRemoved;
      let created = false;
      const offscreenMessages = [];
      const prefix = "chrome-extension://record-demo/";
      const url = "http://127.0.0.1/demo";
      const event = { addListener: () => {} };
      globalThis.chrome = {
        runtime: {
          getURL: (name) => prefix + name,
          getContexts: async () => (created ? [{}] : []),
          onMessage: {
            addListener(listener) {
              dispatch = listener;
            },
          },
          sendMessage: async ({ type }) => {
            offscreenMessages.push(type);
          },
        },
        offscreen: {
          async createDocument() {
            if (pause === "document") {
              entered.release();
              await resume.pending;
            }
            created = true;
          },
        },
        tabs: {
          get: async () => ({ url }),
          onRemoved: {
            addListener(listener) {
              tabRemoved = listener;
            },
          },
          onUpdated: event,
          onReplaced: event,
        },
        scripting: { executeScript: async () => [{ result: { valid: true } }] },
        tabCapture: {
          async getMediaStreamId() {
            entered.release();
            await resume.pending;
            return "synthetic-id";
          },
        },
      };
      try {
        await import(
          `../../.agents/skills/record-demo/scripts/edge-worker.mjs?${pause}-${reason}`
        );
        function popup(type, message) {
          return new Promise((resolve) =>
            dispatch(
              { to: "worker", type, ...message },
              { url: prefix + "edge-popup.html" },
              resolve,
            ),
          );
        }
        const arming = popup("arm", {
          tab: { id: 17, url },
          input: {
            start: "text:Demo",
            success: "text:Done",
            armSeconds: reason === "start-timeout" ? 1 : 300,
          },
        });
        await entered.pending;
        if (reason === "target-lost") tabRemoved(17);
        if (reason === "cancelled") await popup("cancel");
        assert.deepEqual(await arming, {
          phase: "finished",
          outcome: "incomplete",
          reason,
        });
        resume.release();
        await new Promise(setImmediate);
        assert.ok(!offscreenMessages.includes("start"));
      } finally {
        delete globalThis.chrome;
      }
    },
  );
}

test("the offscreen document stops a stream that arrives after the target is lost", async () => {
  const opening = gate();
  const entered = gate();
  const finished = gate();
  const originalNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  let dispatch;
  let stopped = 0;
  const origin = "chrome-extension://record-demo/";
  globalThis.chrome = {
    runtime: {
      getURL: (name) => origin + name,
      onMessage: {
        addListener(listener) {
          dispatch = listener;
        },
      },
      async sendMessage(message) {
        if (message.type === "observe") return { valid: true };
        if (message.type === "result") finished.release(message.result);
      },
    },
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia() {
          entered.release();
          return opening.pending;
        },
      },
    },
  });
  try {
    await import("../../.agents/skills/record-demo/scripts/edge-offscreen.mjs");
    const worker = (type) =>
      dispatch(
        {
          to: "offscreen",
          id: "session",
          type,
          streamId: "sample",
          expiresAt: Date.now() + 3_000,
        },
        { url: origin + "edge-worker.mjs" },
        () => {},
      );
    worker("start");
    await entered.pending;
    worker("invalidate");
    opening.release({
      getTracks: () => [
        {
          stop: () => {
            stopped++;
          },
        },
      ],
    });
    assert.deepEqual(await finished.pending, {
      outcome: "incomplete",
      reason: "target-lost",
    });
    assert.equal(stopped, 1);
  } finally {
    delete globalThis.chrome;
    Object.defineProperty(globalThis, "navigator", originalNavigator);
  }
});
