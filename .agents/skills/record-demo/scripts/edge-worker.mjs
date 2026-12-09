import { checkpoints, sessionOptions } from "./lifecycle.mjs";

const offscreenUrl = "edge-offscreen.html";
let session;
let status = { phase: "idle" };
let creatingOffscreen;

function sendOffscreen(type, data) {
  return chrome.runtime.sendMessage({ to: "offscreen", type, ...data });
}

async function findOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(offscreenUrl)],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (!creatingOffscreen) {
    creatingOffscreen = (async () => {
      if (await findOffscreen()) return;
      await chrome.offscreen.createDocument({
        url: offscreenUrl,
        reasons: ["USER_MEDIA", "BLOBS"],
        justification:
          "Record the selected demo tab and finalize its local video",
      });
    })().finally(() => {
      creatingOffscreen = undefined;
    });
  }
  return creatingOffscreen;
}

function sameOrigin(url, origin) {
  return Boolean(url) && URL.canParse(url) && new URL(url).origin === origin;
}

function destination(value) {
  if (!value) return "record-demo";
  if (
    typeof value !== "string" ||
    value.length > 150 ||
    !value
      .split("/")
      .every((part) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(part)) ||
    /\.(mp4|webm)$/i.test(value)
  ) {
    throw new Error(
      "Use a filename stem or subfolder inside Downloads, without an extension.",
    );
  }
  return value;
}

// This function runs in an isolated world in the selected tab's top frame.
function readCheckpoints(origin, matchers) {
  if (location.origin !== origin) return { valid: false };
  function positionedContainer(element, fixed) {
    for (
      let ancestor = element.parentElement;
      ancestor;
      ancestor = ancestor.parentElement
    ) {
      const style = getComputedStyle(ancestor);
      if (
        (!fixed && style.position !== "static") ||
        [
          style.transform,
          style.translate,
          style.rotate,
          style.scale,
          style.perspective,
          style.filter,
          style.backdropFilter,
        ].some((value) => value && value !== "none") ||
        /\b(?:paint|layout|strict|content)\b/.test(style.contain) ||
        style.contentVisibility === "auto"
      )
        return ancestor;
    }
    return null;
  }
  function clipToViewport(element, text = false) {
    const region = { top: 0, left: 0, bottom: innerHeight, right: innerWidth };
    for (let ancestor = element; ancestor;) {
      const { overflowX, overflowY, contain, position } =
        getComputedStyle(ancestor);
      const next =
        position === "fixed" || position === "absolute"
          ? positionedContainer(ancestor, position === "fixed")
          : ancestor.parentElement;
      const paint = /\b(?:paint|strict|content)\b/.test(contain);
      if (
        (!text && ancestor === element) ||
        (!paint && overflowX === "visible" && overflowY === "visible")
      ) {
        ancestor = next;
        continue;
      }
      const box = ancestor.getBoundingClientRect();
      if (paint || overflowX !== "visible") {
        const scale = ancestor.offsetWidth
          ? box.width / ancestor.offsetWidth
          : 1;
        const left = box.left + ancestor.clientLeft * scale;
        region.left = Math.max(region.left, left);
        region.right = Math.min(
          region.right,
          left + ancestor.clientWidth * scale,
        );
      }
      if (paint || overflowY !== "visible") {
        const scale = ancestor.offsetHeight
          ? box.height / ancestor.offsetHeight
          : 1;
        const top = box.top + ancestor.clientTop * scale;
        region.top = Math.max(region.top, top);
        region.bottom = Math.min(
          region.bottom,
          top + ancestor.clientHeight * scale,
        );
      }
      ancestor = next;
    }
    if (text) {
      const rounding = 1;
      return (rect) =>
        rect.left >= region.left - rounding &&
        rect.right <= region.right + rounding &&
        rect.top >= region.top - rounding &&
        rect.bottom <= region.bottom + rounding;
    }
    return (rect) =>
      Math.min(rect.right, region.right) > Math.max(rect.left, region.left) &&
      Math.min(rect.bottom, region.bottom) > Math.max(rect.top, region.top);
  }
  const rendered = (element) =>
    element.checkVisibility({
      checkOpacity: true,
      checkVisibilityCSS: true,
    });
  function visibleText(element) {
    const nodes = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let hasText = false;
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
      if (!node.data.trim()) continue;
      const owner = node.parentElement;
      // CSS visibility and display can exclude descendants from innerText.
      // Opacity leaves text in innerText, so require that part to paint too.
      if (getComputedStyle(owner).visibility !== "visible") continue;
      range.selectNodeContents(node);
      const boxes = [...range.getClientRects()].filter(
        (rect) => rect.width > 0 && rect.height > 0,
      );
      if (!boxes.length) continue;
      if (!rendered(owner) || !boxes.every(clipToViewport(owner, true)))
        return false;
      hasText = true;
    }
    return hasText;
  }
  function matches({ kind, text }) {
    if (kind === "selector") {
      return [...document.querySelectorAll(text)].some(
        (element) =>
          rendered(element) &&
          [...element.getClientRects()].some(clipToViewport(element)),
      );
    }
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_ELEMENT,
    );
    for (
      let element = walker.nextNode();
      element;
      element = walker.nextNode()
    ) {
      if (
        element.innerText?.trim().replace(/\s+/g, " ") === text &&
        visibleText(element)
      ) {
        return true;
      }
    }
    return false;
  }
  return {
    valid: true,
    start: matches(matchers.start),
    success: matches(matchers.success),
    failure: matchers.failures.some(matches),
  };
}

async function observe(candidate) {
  if (candidate !== session || candidate.invalid) return { valid: false };
  const tab = await chrome.tabs.get(candidate.tabId);
  if (
    !sameOrigin(tab.url, candidate.origin) ||
    (tab.pendingUrl && !sameOrigin(tab.pendingUrl, candidate.origin))
  )
    return { valid: false };
  const [observation] = await chrome.scripting.executeScript({
    target: { tabId: candidate.tabId },
    func: readCheckpoints,
    args: [candidate.origin, candidate.matchers],
  });
  if (candidate.invalid || candidate !== session) return { valid: false };
  return observation.result;
}

async function arm(tab, input) {
  if (session)
    throw new Error("Stop the current recording before arming another tab.");
  if (!Number.isInteger(tab?.id) || !/^https?:\/\//.test(tab.url ?? "")) {
    throw new Error("Open the approved HTTP or HTTPS demo tab first.");
  }
  const options = sessionOptions(input);
  const candidate = {
    id: crypto.randomUUID(),
    tabId: tab.id,
    origin: new URL(tab.url).origin,
    matchers: checkpoints(input, ["selector", "text"]),
    destination: destination(input.destination),
    expiresAt: Date.now() + options.armMs,
  };
  session = candidate;
  status = { phase: "arming" };
  const interrupted = new Promise((resolve) => {
    candidate.interrupt = (reason) => {
      candidate.interrupted ??= reason;
      resolve(candidate.interrupted);
    };
  });
  const timer = setTimeout(
    () => candidate.interrupt("start-timeout"),
    Math.min(options.armMs, 10_000),
  );

  function checkCandidate() {
    return (
      candidate === session &&
      !candidate.interrupted &&
      Date.now() < candidate.expiresAt
    );
  }
  async function openStream() {
    await ensureOffscreen();
    if (!checkCandidate()) return candidate.interrupted ?? "start-timeout";
    if (!(await observe(candidate)).valid) return "target-lost";
    if (!checkCandidate()) return candidate.interrupted ?? "start-timeout";
    const streamId = await chrome.tabCapture.getMediaStreamId({
      targetTabId: candidate.tabId,
    });
    if (!checkCandidate()) return candidate.interrupted ?? "start-timeout";
    candidate.sent = true;
    const acknowledgement = await sendOffscreen("start", {
      id: candidate.id,
      streamId,
      options,
      expiresAt: candidate.expiresAt,
    });
    if (!acknowledgement?.ok)
      throw new Error("Edge could not stream the selected tab.");
  }

  try {
    const reason = await Promise.race([openStream(), interrupted]);
    if (reason && session === candidate) {
      session = undefined;
      status = { phase: "finished", outcome: "incomplete", reason };
      if (candidate.sent) {
        void sendOffscreen("invalidate", { id: candidate.id }).catch(() => {});
      }
    }
    return status;
  } catch (error) {
    if (session === candidate) {
      session = undefined;
      status = { phase: "error", message: error.message };
    }
    throw error;
  } finally {
    clearTimeout(timer);
    candidate.interrupt = undefined;
  }
}

function invalidate(tabId) {
  const candidate = session;
  if (candidate?.tabId !== tabId || candidate.released) return;
  candidate.invalid = true;
  candidate.interrupt?.("target-lost");
  if (candidate.sent) {
    void sendOffscreen("invalidate", { id: candidate.id }).catch(() => {});
  }
}

chrome.tabs.onRemoved.addListener(invalidate);
chrome.tabs.onReplaced.addListener((_added, removed) => invalidate(removed));
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (session?.tabId !== tabId) return;
  const destination = change.url ?? tab.pendingUrl;
  if (change.url !== undefined || change.status === "loading") {
    if (!sameOrigin(destination, session.origin)) invalidate(tabId);
  }
});

async function download(candidate, message, sender) {
  if (
    candidate.invalid ||
    !(await observe(candidate)).valid ||
    !["mp4", "webm"].includes(message.extension) ||
    !message.url.startsWith(`blob:${new URL(sender.url).origin}/`)
  ) {
    invalidate(candidate.tabId);
    return undefined;
  }
  // The offscreen document has stopped the stream and validated the video.
  // Navigation after that boundary cannot change the captured content.
  candidate.released = true;
  const filename = `${candidate.destination}-${candidate.id}.${message.extension}`;
  const id = await chrome.downloads.download({
    url: message.url,
    filename,
    conflictAction: "uniquify",
    saveAs: false,
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void chrome.downloads.cancel(id).catch(() => {});
      cleanup();
      reject(new Error("Video download did not finish."));
    }, 20_000);
    function cleanup() {
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(changed);
    }
    async function inspectDownload() {
      const [item] = await chrome.downloads.search({ id });
      if (item?.state === "complete") {
        cleanup();
        resolve({ path: item.filename });
      }
      if (item?.state === "interrupted") {
        cleanup();
        reject(new Error("Video download was interrupted."));
      }
    }
    function changed() {
      void inspectDownload().catch((error) => {
        cleanup();
        reject(error);
      });
    }
    chrome.downloads.onChanged.addListener(changed);
    changed();
  });
}

async function dispatch(message, sender) {
  if (sender.url === chrome.runtime.getURL("edge-popup.html")) {
    if (message.type === "status") {
      if (status.phase === "idle" && (await findOffscreen())) {
        return (await sendOffscreen("last-result")) ?? status;
      }
      return status;
    }
    if (message.type === "arm") return arm(message.tab, message.input);
    if (message.type === "cancel" && session) {
      const candidate = session;
      candidate.interrupt?.("cancelled");
      if (candidate.sent) await sendOffscreen("cancel", { id: candidate.id });
      return { ok: true };
    }
  }
  if (sender.url !== chrome.runtime.getURL(offscreenUrl)) return undefined;
  if (!session || message.id !== session.id) return { valid: false };
  if (message.type === "observe") return observe(session);
  if (message.type === "save") return download(session, message, sender);
  if (message.type === "phase") status = { phase: message.phase };
  if (message.type === "result") {
    status = { phase: "finished", ...message.result };
    session = undefined;
  }
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.to !== "worker") return false;
  dispatch(message, sender).then(reply, (error) =>
    reply({ error: error.message }),
  );
  return true;
});
