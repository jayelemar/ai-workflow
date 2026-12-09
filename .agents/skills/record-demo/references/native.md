# Native recording

Use an Android emulator or an iOS simulator reserved for the demo. Confirm the app and stable device identity from the current device inventory. Use a simulator without personal accounts or personal notifications. For iOS, use DeviceHub to select and interact with the simulator. Open the intended app before arming. Keep the emulator or simulator on that app for the entire clip. An app switch or a detected notification during capture invalidates the recording.

Put the approved session inputs in a local JSON file outside tracked source. For example:

```json
{
  "platform": "android",
  "device": "emulator-5556",
  "adbPort": 5037,
  "app": "com.example.demo",
  "start": "id:com.example.demo:id/intro",
  "success": "text:Application sent",
  "failures": ["text:Verification failed"],
  "armSeconds": 300,
  "captureSeconds": 180
}
```

On Android, set `adbPort` to the selected emulator's local ADB endpoint. Checkpoints use an exact resource ID, text label, or content description. A notification posted during capture discards the clip. On iOS, set `platform` to `ios`, use the simulator UDID and app bundle ID, and omit `adbPort`. The iOS adapter checks SpringBoard's foreground-app events and matches exact visible lines with Vision. Its Xcode screenshot is briefly stored in the recorder's private temporary directory and removed after each observation. If the app has been open for more than ten minutes, return to it through DeviceHub while the recorder is armed so it can verify the foreground transition.

Run the helper in a streaming terminal and keep its process handle:

```bash
rtk proxy fnm exec --using=22.23.1 -- node '<skill-dir>/scripts/native.mjs' '<session-config.json>'
```

When the helper reports `armed`, ask the user to proceed or begin the approved steps. Wait for `recording` before moving on from the opening checkpoint. Keep the result screen visible for the two-second hold. To stop early, send Ctrl+C to the helper and wait for the final JSON message. The final message carries the outcome and the path when the helper saved a playable MP4.

The default output is a unique file in Downloads. In tracked execution, set `output` to an absolute, unused `.mp4` path in the existing task artifact directory. The helper preserves any existing file at the requested path.
