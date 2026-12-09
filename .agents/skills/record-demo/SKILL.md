---
name: record-demo
description: Record a focused demo automatically when a chosen screen appears on an Android emulator, iOS simulator, or Microsoft Edge tab. Use when the user wants a video of a specific flow or test outcome, whether they drive the app or ask Codex to drive it.
---

# Record Demo

Agree on one approved target, a visible start checkpoint, a visible success checkpoint, and any known failure checkpoints. Infer them from the requested flow when clear. Use an isolated test surface and demo data. Keep credentials, identity documents, and OTP entry outside the recording. Ask the user before arming if the requested target or the intended evidence is unclear.

- For Android or iOS, read [Native recording](references/native.md). Use the selected device's stable identity and the intended app's package or bundle ID.
- For Microsoft Edge, read [Edge recording](references/edge.md). Have the user arm the chosen tab once from the extension.
- For an example that starts after setup, read [Rave identity verification demo](references/rave-identity-verification.md).

Tell the driver what screen will start recording and what screen will end it. Wait for capture to start before moving on from the opening screen. In either driving mode, the recorder starts and stops by itself. Once a result is visible, keep it onscreen until capture stops. A deadline ends a run that never reaches a checkpoint. The recorder can also be stopped early.

Return the actual video path and whether the observed flow succeeded, failed, or ended incomplete. When no playable clip was saved, report the reason. Recording authorization covers the evidence only. Any actions performed in the application still require the authorization applicable to that test.
