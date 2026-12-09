import { recordDemo } from "./lifecycle.mjs";

let active;
let lastResult;

function within(promise, timeoutMs, { signal, onTimeout } = {}) {
  let timer;
  let abort;
  const expiration = new Promise((_, reject) => {
    abort = () =>
      reject(new Error("The Edge capture operation was interrupted."));
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error("Edge capture operation timed out."));
    }, timeoutMs);
  });
  return Promise.race([promise, expiration]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  });
}

function worker(id, type, data) {
  return chrome.runtime
    .sendMessage({ to: "worker", id, type, ...data })
    .then((response) => {
      if (response?.error) throw new Error(response.error);
      return response;
    });
}

function decode(url) {
  const video = document.createElement("video");
  const loaded = new Promise((resolve, reject) => {
    video.addEventListener(
      "loadeddata",
      () => resolve(video.videoWidth > 0 && video.videoHeight > 0),
      { once: true },
    );
    video.addEventListener(
      "error",
      () => reject(new Error("The browser could not decode the demo video.")),
      { once: true },
    );
  });
  video.preload = "auto";
  video.src = url;
  return within(loaded, 5_000).finally(() => {
    video.removeAttribute("src");
    video.load();
  });
}

async function record({ id, streamId, options, expiresAt }, { cancel, scope }) {
  let expired = false;
  const signal = AbortSignal.any([cancel.signal, scope.signal]);
  const remaining = (limit) =>
    Math.min(limit, Math.max(0, expiresAt - Date.now()));
  if (
    !(await within(worker(id, "observe"), remaining(2_500), { signal }))?.valid
  )
    scope.abort();
  if (scope.signal.aborted || cancel.signal.aborted) {
    throw new Error("The recording ended before the tab stream opened.");
  }
  if (!remaining(8_000)) throw new Error("The Edge arming window expired.");
  const stream = await within(
    navigator.mediaDevices
      .getUserMedia({
        video: {
          mandatory: {
            chromeMediaSource: "tab",
            chromeMediaSourceId: streamId,
          },
        },
        audio: false,
      })
      .then((value) => {
        if (expired || scope.signal.aborted || cancel.signal.aborted) {
          value.getTracks().forEach((track) => track.stop());
          throw new Error("The recording ended before the tab stream opened.");
        }
        return value;
      }),
    remaining(8_000),
    {
      signal,
      onTimeout: () => {
        expired = true;
      },
    },
  );
  for (const track of stream.getTracks()) {
    track.addEventListener("ended", () => scope.abort(), { once: true });
  }

  let recorder;
  let chunks;
  let completed;
  let recorderFailed = false;
  let finalizing = false;
  return recordDemo({
    options: { ...options, armMs: remaining(options.armMs) },
    cancel: cancel.signal,
    scope: scope.signal,
    health: () => !recorderFailed && recorder?.state !== "inactive",
    state: (phase) => {
      void worker(id, "phase", { phase }).catch(() => scope.abort());
    },
    observe: () => within(worker(id, "observe"), 2_500),
    async start() {
      const mimeType = [
        "video/mp4",
        "video/webm;codecs=vp8",
        "video/webm",
      ].find((type) => MediaRecorder.isTypeSupported(type));
      if (!mimeType) throw new Error("Edge has no compatible video encoder.");
      recorder = new MediaRecorder(stream, { mimeType });
      chunks = [];
      const ready = new Promise((resolve, reject) => {
        recorder.addEventListener("start", resolve, { once: true });
        recorder.addEventListener("error", reject, { once: true });
      });
      completed = new Promise((resolve) => {
        recorder.addEventListener("dataavailable", ({ data }) => {
          if (data.size) chunks.push(data);
        });
        recorder.addEventListener("stop", () => resolve(true), { once: true });
        recorder.addEventListener("error", () => resolve(false), {
          once: true,
        });
      });
      recorder.addEventListener(
        "error",
        () => {
          recorderFailed = true;
        },
        { once: true },
      );
      recorder.addEventListener(
        "stop",
        () => {
          recorderFailed = !finalizing;
        },
        { once: true },
      );
      recorder.start(1_000);
      await within(ready, 5_000);
    },
    async finish(keep) {
      finalizing = true;
      try {
        if (recorder && recorder.state !== "inactive") recorder.stop();
        if (completed && !(await within(completed, 5_000))) return undefined;
      } finally {
        stream.getTracks().forEach((track) => track.stop());
      }
      if (!keep || !chunks?.length || scope.signal.aborted) return undefined;
      const blob = new Blob(chunks, { type: recorder.mimeType });
      const url = URL.createObjectURL(blob);
      try {
        if (!(await decode(url)) || scope.signal.aborted) return undefined;
        return await within(
          worker(id, "save", {
            url,
            extension: recorder.mimeType.startsWith("video/mp4")
              ? "mp4"
              : "webm",
          }),
          25_000,
        );
      } finally {
        URL.revokeObjectURL(url);
      }
    },
  });
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const workerOrigin = chrome.runtime.getURL("edge-worker.mjs");
  if (message.to !== "offscreen" || sender.url !== workerOrigin) return false;
  if (message.type === "last-result") {
    reply(lastResult);
    return false;
  }
  if (message.type === "start" && !active) {
    const current = {
      id: message.id,
      cancel: new AbortController(),
      scope: new AbortController(),
    };
    active = current;
    lastResult = undefined;
    void record(message, current)
      .catch((error) => {
        if (current.scope.signal.aborted) {
          return { outcome: "incomplete", reason: "target-lost" };
        }
        if (current.cancel.signal.aborted) {
          return { outcome: "incomplete", reason: "cancelled" };
        }
        if (Date.now() >= message.expiresAt) {
          return { outcome: "incomplete", reason: "start-timeout" };
        }
        current.scope.abort();
        return {
          outcome: "error",
          reason: "tab-stream-error",
          detail:
            error instanceof DOMException
              ? `${error.name}: ${error.message}`
              : undefined,
        };
      })
      .then(async (result) => {
        active = undefined;
        lastResult = { phase: "finished", ...result };
        await worker(current.id, "result", { result });
      })
      .catch(() => {});
    reply({ ok: true });
  } else if (active?.id === message.id) {
    if (message.type === "invalidate") active.scope.abort();
    if (message.type === "cancel") active.cancel.abort();
    reply({ ok: true });
  }
  return false;
});
