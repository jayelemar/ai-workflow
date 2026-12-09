import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import {
  command,
  terminate,
  watch,
  within,
} from "../../.agents/skills/record-demo/scripts/native-process.mjs";

test("long-running native children have their own terminal process group", async () => {
  const child = watch(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    () => {},
  );
  try {
    const group = await command("ps", [
      "-o",
      "pgid=",
      "-p",
      String(child.child.pid),
    ]);
    assert.equal(Number(group.toString().trim()), child.child.pid);
  } finally {
    await terminate(child);
  }
});

test("termination reaches the detached process group after its leader exits", async () => {
  const detached = watch(
    process.execPath,
    [
      "-e",
      `
      require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
        { stdio: "inherit" });
      process.exit(0);
    `,
    ],
    () => {},
  );
  await within(once(detached.child, "exit"), 3_000);
  assert.equal(await within(terminate(detached), 3_000), true);
  assert.ok(detached.isClosed());
});

test("a managed native child forwards binary media unchanged", async () => {
  const source = watch(
    process.execPath,
    ["-e", "process.stdout.write(Buffer.from([0, 10, 255]))"],
    () => {},
    { frames: true },
  );
  const chunks = [];
  for await (const chunk of source.child.stdout) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from([0, 10, 255]));
  assert.ok(await source.done);
});
