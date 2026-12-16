import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("storage inventory and individually authorized cleanup regressions", () => {
  const suite = fileURLToPath(
    new URL("./storage/regressions.py", import.meta.url),
  );
  const result = spawnSync("python3", ["-B", suite], {
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
