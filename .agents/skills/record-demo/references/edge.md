# Edge recording

Load the local extension once in the Edge profile used for the demo. Open `edge://extensions`, enable **Developer mode**, choose **Load unpacked**, and select this skill's `scripts` directory. The extension uses access to the tab selected by your action and saves video locally through Edge downloads.

1. Open the approved demo tab and navigate past any sign-in or sensitive setup. Open **Record Demo** from Edge's Extensions menu.
2. Enter exact visible labels using `text:` or CSS selectors using `selector:`. Set the starting and success checkpoints and add known failure checkpoints if needed. The default limits are five minutes to reach the start and three minutes for the clip. **Recording options** can shorten either limit and set a filename stem or subfolder inside Edge's download directory.
3. Select **Arm this tab**. The agent asks you to take this step even when the agent will drive the flow. The extension acquires the tab stream at arming. It starts the video at the first matching checkpoint. Reopen the popup to see the status. Keep the starting screen visible until the popup says **Recording the selected tab**.
4. Close the popup and drive the flow, or let the agent drive it. Leave the result onscreen briefly. The clip stops automatically. To stop early, reopen the popup and choose **Stop recording**.
5. Reopen the popup for the result and saved path. Edge writes MP4 when supported and otherwise writes WebM. For a tracked task, copy the finished file to the task's authorized artifact directory after verifying the path and format.

The capture stays with the armed tab when you change focus. A tab close, lost access, or unverified navigation discards the clip. Re-arm after an origin change. A full page load can also end the clip if Edge cannot verify its destination before capture continues.
