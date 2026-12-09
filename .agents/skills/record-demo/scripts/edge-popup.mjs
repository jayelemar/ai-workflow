const form = document.querySelector("#arm");
const feedback = document.querySelector("#status");
const stop = document.querySelector("#stop");
const phases = {
  idle: "Use selector: or text: for each checkpoint.",
  arming: "Opening the selected tab stream…",
  armed: "Waiting for the start checkpoint.",
  starting: "Starting the recording…",
  recording: "Recording the selected tab.",
  finalizing: "Checking and saving the video…",
};
const reasons = {
  "success-checkpoint": "Success checkpoint reached.",
  "failure-checkpoint": "Failure checkpoint reached.",
  "start-timeout": "The start checkpoint did not appear.",
  "capture-timeout": "Recording reached its time limit.",
  "target-lost":
    "The selected tab could no longer be verified. No video was saved.",
  cancelled: "Recording stopped early.",
  "invalid-video": "The video could not be read.",
  "finalize-error": "The video could not be saved.",
  "tab-stream-error": "Edge could not open the selected tab stream.",
};
let submitting = false;
let failure;

async function request(type, data) {
  const response = await chrome.runtime.sendMessage({
    to: "worker",
    type,
    ...data,
  });
  if (response?.error) throw new Error(response.error);
  return response;
}

async function refresh() {
  try {
    const status = await request("status");
    const active =
      Object.hasOwn(phases, status.phase) && status.phase !== "idle";
    form.hidden = active;
    stop.hidden = !active;
    const outcome =
      reasons[status.reason] ?? status.message ?? "Capture ended.";
    const result = status.detail ? `${outcome} (${status.detail})` : outcome;
    const message =
      phases[status.phase] ??
      (status.path ? `${result} Saved to ${status.path}` : result);
    feedback.textContent = failure ?? message;
  } catch {
    feedback.textContent = "Could not read the current recording status.";
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submitting) return;
  submitting = true;
  failure = undefined;
  try {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    const input = Object.fromEntries(new FormData(form));
    input.failures = input.failures
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    input.armSeconds = Number(input.armSeconds);
    input.captureSeconds = Number(input.captureSeconds);
    await request("arm", { tab: { id: tab.id, url: tab.url }, input });
  } catch (error) {
    failure = error.message;
  } finally {
    submitting = false;
    await refresh();
  }
});

stop.addEventListener("click", async () => {
  try {
    await request("cancel");
  } catch (error) {
    failure = error.message;
  }
  await refresh();
});

void refresh();
setInterval(refresh, 500);
