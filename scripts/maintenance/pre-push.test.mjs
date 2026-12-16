import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  copyFile,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  writeFile,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { localInstructionContext, workflowRoot } from "./health-check.mjs";
import { outgoingChecks, selectTests } from "./pre-push.mjs";

const local = "a".repeat(40);
const remote = "b".repeat(40);
const zero = "0".repeat(40);
const update = `refs/heads/work ${local} refs/heads/work ${remote}\n`;
const guidance = "scripts/maintenance/workflow-guidance.test.mjs";
const result = (stdout = "", exitCode = 0) => ({
  stdout,
  stderr: "",
  exitCode,
});

test("ordinary skill and documentation edits avoid expensive Git fixtures", () => {
  for (const file of [
    "README.md",
    "AGENTS.md",
    "docs/notes.md",
    "docs/subagent-dispatch.md",
    "prompts/manage-instructions.md",
    "instructions/mobile/ui.md",
    ".agents/skills/brainstorm/SKILL.md",
    ".agents/skills/brainstorm/agents/openai.yaml",
  ]) {
    assert.deepEqual(selectTests([file]), [guidance], file);
  }
});

test("executable instructions and production scripts select their regression suites", () => {
  const cases = [
    [
      ".agents/skills/worktree-setup/references/context-copy.md",
      "scripts/maintenance/worktree-context.test.mjs",
    ],
    [
      ".agents/skills/worktree-setup/SKILL.md",
      "scripts/maintenance/worktree-context.test.mjs",
    ],
    [
      "scripts/setup/agents-override.mjs",
      "scripts/setup/agents-override.test.mjs",
    ],
    ["docs/codex-setup.md", "scripts/setup/agents-override.test.mjs"],
    ["docs/codex-setup-recovery.md", "scripts/setup/agents-override.test.mjs"],
    [
      "scripts/maintenance/cleanup-storage.py",
      "scripts/maintenance/cleanup-storage.test.mjs",
    ],
    [
      "scripts/maintenance/storage/files.py",
      "scripts/maintenance/cleanup-storage.test.mjs",
    ],
    [
      ".agents/skills/cleanup-storage/SKILL.md",
      "scripts/maintenance/cleanup-storage.test.mjs",
    ],
    [
      "scripts/maintenance/cleanup-local.mjs",
      "scripts/maintenance/cleanup-local.test.mjs",
    ],
    [
      "scripts/maintenance/cleanup-codex-history.mjs",
      "scripts/maintenance/cleanup-codex-history.test.mjs",
    ],
    [
      "scripts/maintenance/session-prune-unlink.py",
      "scripts/maintenance/cleanup-codex-history.test.mjs",
    ],
    [
      "scripts/maintenance/health-check.mjs",
      "scripts/maintenance/health-check.test.mjs",
    ],
    [
      "scripts/maintenance/pre-push.mjs",
      "scripts/maintenance/pre-push.test.mjs",
    ],
    [
      "scripts/maintenance/verification-context.mjs",
      "scripts/maintenance/health-check.test.mjs",
    ],
    [".husky/pre-push", "scripts/maintenance/git-hooks.test.mjs"],
  ];
  for (const [file, expected] of cases)
    assert.ok(selectTests([file]).includes(expected), file);
  assert.ok(
    selectTests(["scripts/maintenance/pre-push.test.mjs"]).includes(
      "scripts/maintenance/pre-push.test.mjs",
    ),
  );
  assert.equal(selectTests(["scripts/unknown.mjs"]), null);
  assert.equal(
    selectTests([".agents/skills/brainstorm/scripts/helper.py"]),
    null,
  );
  for (const file of [
    "package.json",
    "pnpm-lock.yaml",
    ".gitignore",
    ".codex/config.toml",
  ])
    assert.equal(selectTests([file]), null);
});

test("ref updates combine selected checks for the same commit and treat path names literally", async () => {
  const argumentsSeen = [];
  const comparisons = [
    "README.md\0docs/a b.md\0",
    "scripts/setup/agents-override.mjs\0",
  ];
  const checks = await outgoingChecks(update + update, async (args) => {
    argumentsSeen.push(args);
    if (args.includes("--end-of-options") && args.at(-1) !== "refs/heads/work")
      return result("", 1);
    return result(
      args[0] === "rev-parse"
        ? `${local}\n`
        : args[0] === "diff"
          ? comparisons.shift()
          : "",
    );
  });
  assert.deepEqual(
    [...checks],
    [[local, [guidance, "scripts/setup/agents-override.test.mjs"].sort()]],
  );
  assert.deepEqual(
    argumentsSeen.find(([command]) => command === "diff"),
    [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      `${remote}^{commit}`,
      local,
      "--",
    ],
  );
  assert.equal(selectTests(["docs/line\nbreak.md"]), null);
});

test("named ref batches do a bounded amount of Git work per ref", async () => {
  const refs = Array.from(
    { length: 40 },
    (_, index) => `refs/tags/tag-${index}`,
  );
  const updates = refs
    .map((ref) => `${ref} ${local} ${ref} ${zero}\n`)
    .join("");
  const namedRefs = new Set(refs);
  let gitCalls = 0;
  const checks = await outgoingChecks(updates, async (args) => {
    gitCalls++;
    if (args[0] === "check-ref-format") return result();
    if (args.includes("--end-of-options") && !namedRefs.has(args.at(-1)))
      return result("", 1);
    return result(`${local}\n`);
  });
  assert.deepEqual([...checks], [[local, null]]);
  assert.ok(gitCalls <= refs.length * 4, `Used ${gitCalls} Git calls`);
});

test("new refs, missing bases, direct runs, and malformed input select the appropriate path", async () => {
  const source = async (args) =>
    args[0] === "rev-parse"
      ? result(`${local}\n`)
      : result("", args[0] === "diff" ? 1 : 0);
  for (const input of ["", update, update.replace(remote, zero)]) {
    assert.deepEqual(
      [...(await outgoingChecks(input, source))],
      [[local, null]],
    );
  }
  assert.equal(
    (await outgoingChecks(`(delete) ${zero} refs/heads/work ${remote}`, source))
      .size,
    0,
  );
  await assert.rejects(
    outgoingChecks("malformed", () => assert.fail("Unexpected Git call")),
    /Malformed/,
  );
  await assert.rejects(
    outgoingChecks(update, async (args) =>
      args.includes("--end-of-options")
        ? result(`${local}\n`)
        : result("", args[0] === "rev-parse" ? 1 : 0),
    ),
    /Outgoing commit unavailable/,
  );
  for (const invalid of [
    `refs/heads/work ${zero} refs/heads/work ${zero}`,
    `(delete) ${zero} work ${remote}`,
    update,
  ]) {
    await assert.rejects(
      outgoingChecks(
        invalid,
        () => assert.fail("Unexpected Git call"),
        invalid === update ? 64 : 40,
      ),
      /Malformed/,
    );
  }
});

async function fixture(t, { parent = false } = {}) {
  const temporary = await realpath(
    await mkdtemp(path.join(tmpdir(), "ai-push-test-")),
  );
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const workspace = path.join(temporary, "workspace");
  const root = path.join(workspace, ".ai");
  const remotePath = path.join(temporary, "remote.git");
  const scratch = path.join(temporary, "scratch");
  await mkdir(root, { recursive: true });
  await mkdir(scratch);
  const env = {
    ...process.env,
    TMPDIR: scratch,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    HUSKY: "1",
  };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
  ])
    delete env[key];
  const run = (command, args, cwd = root) =>
    spawnSync(command, args, { cwd, env, encoding: "utf8" });
  const git = (...args) => {
    const outcome = run("git", args);
    assert.equal(outcome.status, 0, outcome.stderr || outcome.stdout);
    return outcome.stdout.trim();
  };
  if (parent) git("-C", workspace, "init", "-q");
  git("init", "-qb", "fixture");
  git("init", "--bare", remotePath);
  git("remote", "add", "origin", remotePath);
  git("config", "core.hooksPath", ".hooks");
  const put = async (relative, content) => {
    const destination = path.join(root, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, content);
  };
  await mkdir(path.join(root, ".hooks"));
  // The fixture invokes the production hook with the fixture repository as its root.
  await writeFile(
    path.join(root, ".hooks/pre-push"),
    `#!/bin/sh\nexec node ${JSON.stringify(path.join(temporary, "fixture-hook.mjs"))}\n`,
    { mode: 0o755 },
  );
  await writeFile(
    path.join(temporary, "fixture-hook.mjs"),
    `import { readFileSync } from 'node:fs';\nimport { runPrePush } from ${JSON.stringify(new URL("./pre-push.mjs", import.meta.url).href)};\ntry { process.exitCode = await runPrePush({ updates: readFileSync(0, 'utf8'), root: process.cwd() }) ? 0 : 1; } catch (error) { console.error(error.message); process.exitCode = 1; }\n`,
  );
  await put(
    ".gitignore",
    "/.hooks/\n/instructions/index.md\n/instructions/local/\n/node_modules/\n",
  );
  await put(".node-version", "22.23.1\n");
  await put(
    "package.json",
    JSON.stringify({
      packageManager: "pnpm@11.28.11",
      scripts: {
        health: "node check.mjs",
        "health:full": "node check.mjs full",
        prepare: "exit 99",
      },
    }),
  );
  await put("pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters:\n  .: {}\n");
  await put(
    "instructions/index.md",
    "# Index\n\n## Rules\n\n- Load `local/test.md`.\n",
  );
  await put(
    "instructions/local/test.md",
    "[Additional context](nested/details.md)\n\nSee `.ai/instructions/local/literal.md`.\n",
  );
  await put("instructions/local/nested/details.md", "fixture instructions\n");
  await put("instructions/local/literal.md", "literal reference\n");
  await put("instructions/local/canonical.md", "canonical reference\n");
  await put("instructions/shared/portable.md", "portable guidance\n");
  await put(
    "README.md",
    "See `.ai/instructions/local/canonical.md` and the [portable instructions](/instructions/shared).\n",
  );
  await put(
    "scripts/maintenance/health-check.mjs",
    `import { readFileSync, writeFileSync } from 'node:fs';\nif (process.env.COREPACK_ENABLE_NETWORK !== '0' || process.env.GIT_NO_LAZY_FETCH !== '1') process.exit(2);\nif (readFileSync('instructions/local/nested/details.md', 'utf8') !== 'fixture instructions\\n') process.exit(3);\nif (readFileSync('instructions/local/literal.md', 'utf8') !== 'literal reference\\n' || readFileSync('instructions/local/canonical.md', 'utf8') !== 'canonical reference\\n') process.exit(5);\nconsole.log(process.argv[2] === '--full' ? 'fixture full regression' : 'fixture static health');\nconst state = readFileSync('status.txt','utf8');\nif (state === 'wait') { writeFileSync(process.env.CHECK_STARTED, 'ready'); setInterval(() => {}, 1000); }\nelse if (state !== 'pass') process.exit(4);\n`,
  );
  await put("status.txt", "pass");
  const commit = (subject = "fixture") => {
    git("add", ".");
    git("commit", "-qm", subject);
    return git("rev-parse", "HEAD");
  };
  return {
    temporary,
    workspace,
    root,
    scratch,
    remotePath,
    git,
    put,
    commit,
    run,
    env,
  };
}

test("a real push retains multiline revision expressions and rejects malformed local refs", async (t) => {
  const { git, commit, run } = await fixture(t);
  const previous = commit("older");
  const subject = `fixture subject ${local} refs/heads/lookalike ${remote}`;
  git("commit", "--allow-empty", "-qm", subject, "-m", "fixture body");
  const head = git("rev-parse", "HEAD");
  const pushed = run("git", [
    "push",
    "origin",
    `HEAD^{/${subject}\n\nfixture body}:refs/heads/revision`,
  ]);
  assert.equal(pushed.status, 0, pushed.stderr + pushed.stdout);
  assert.equal(git("rev-parse", "refs/remotes/origin/revision"), head);
  // Both the truncated expression and the full revision resolve, to different commits.
  assert.equal(git("rev-parse", "HEAD^{/!-fixture}"), previous);
  const nested = run("git", [
    "push",
    "origin",
    `HEAD^{/!-fixture} ${previous} refs/heads/lookalike ${zero}\n\nbody}:refs/heads/multiline`,
  ]);
  assert.equal(nested.status, 0, nested.stderr + nested.stdout);
  assert.equal(git("rev-parse", "refs/remotes/origin/multiline"), head);
  git("branch", "doc\u2028updates");
  const unicode = run("git", [
    "push",
    "origin",
    "refs/heads/doc\u2028updates:refs/heads/doc\u00a0updates",
  ]);
  assert.equal(unicode.status, 0, unicode.stderr + unicode.stdout);
  assert.equal(git("rev-parse", "refs/remotes/origin/doc\u00a0updates"), head);
  await assert.rejects(
    outgoingChecks(
      `refs/heads/invalid..name ${head} refs/heads/work ${zero}`,
      async (args) => {
        const response = run("git", args);
        return result(response.stdout, response.status);
      },
    ),
    /Malformed pre-push local ref/,
  );
});

test("a push resolves ref expressions with its command-scoped Git config only in the source", async (t) => {
  const { root, env, git, put, commit, run, remotePath } = await fixture(t);
  const healthScript = "scripts/maintenance/health-check.mjs";
  await put(
    healthScript,
    `${await readFile(path.join(root, healthScript), "utf8")}
if (Object.keys(process.env).some((key) => /^GIT_CONFIG_(COUNT|PARAMETERS|(?:KEY|VALUE)_\\d+)$/.test(key))) throw new Error('Unexpected command-scoped Git config');
`,
  );
  const upstream = commit();
  git("push", "origin", "HEAD:refs/heads/upstream");
  git("commit", "--allow-empty", "-qm", "local branch advances");

  const scoped = run("git", [
    "-c",
    "branch.fixture.remote=origin",
    "-c",
    "branch.fixture.merge=refs/heads/upstream",
    "push",
    "origin",
    "@{upstream}:refs/heads/from-command",
  ]);
  assert.equal(scoped.status, 0, scoped.stdout + scoped.stderr);
  assert.equal(
    git("--git-dir", remotePath, "rev-parse", "refs/heads/from-command"),
    upstream,
  );

  Object.assign(env, {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "branch.fixture.remote",
    GIT_CONFIG_VALUE_0: "origin",
    GIT_CONFIG_KEY_1: "branch.fixture.merge",
    GIT_CONFIG_VALUE_1: "refs/heads/upstream",
  });
  const counted = run("git", [
    "push",
    "origin",
    "@{upstream}:refs/heads/from-env",
  ]);
  assert.equal(counted.status, 0, counted.stdout + counted.stderr);
  assert.equal(
    git("--git-dir", remotePath, "rev-parse", "refs/heads/from-env"),
    upstream,
  );
});

test("a real push with two valid input interpretations asks for a named ref", async (t) => {
  const { git, commit, run, remotePath } = await fixture(t);
  const previous = commit("older");
  git("commit", "--allow-empty", "-qm", "fixture");
  const head = git("rev-parse", "HEAD");
  git("branch", "fixture}");
  const destination = "refs/heads/actual";
  const expression = `HEAD^{/!-fixture} ${previous} refs/heads/lookalike ${zero}\nrefs/heads/fixture}`;
  const rejected = run("git", [
    "push",
    "origin",
    `${expression}:${destination}`,
  ]);
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
  assert.match(
    rejected.stderr,
    /Ambiguous pre-push ref input.*Push a named local ref/,
  );
  assert.doesNotMatch(rejected.stdout, /Pre-push: checking/);
  assert.equal(
    run("git", [
      "--git-dir",
      remotePath,
      "show-ref",
      "--verify",
      "--quiet",
      destination,
    ]).status,
    1,
  );
  git("push", "origin", `refs/heads/fixture}:${destination}`);
  assert.equal(git("--git-dir", remotePath, "rev-parse", destination), head);
});

test("force-updating a tag from a tree to a commit runs full regression", async (t) => {
  const { git, commit, run, remotePath } = await fixture(t);
  const head = commit();
  const destination = "refs/tags/tree-base";
  const tree = git("rev-parse", "HEAD^{tree}");
  git("push", "--no-verify", "origin", `${tree}:${destination}`);
  assert.equal(git("--git-dir", remotePath, "rev-parse", destination), tree);
  const pushed = run("git", ["push", "origin", `+${head}:${destination}`]);
  assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);
  assert.match(pushed.stdout, /fixture full regression/);
  assert.equal(git("--git-dir", remotePath, "rev-parse", destination), head);
});

test("the cached Corepack accepts an integrity-qualified outgoing pin unchanged", async (t) => {
  const { temporary, env, root, git, put, commit, run } = await fixture(t);
  const manifest = JSON.parse(
    await readFile(path.join(root, "package.json"), "utf8"),
  );
  manifest.packageManager =
    "pnpm@11.28.11+sha512.740184d10f81f5d5b165be88560ee7ba62406c4134896abc27a580109eec2f47c1e41d91251c944c2cababcb1c22461799ebb72de2ec625af2030b0e36c735a3";
  await put("package.json", JSON.stringify(manifest));
  const head = commit();
  const pushed = run("git", [
    "push",
    "origin",
    `${head}:refs/heads/integrity-pin`,
  ]);
  assert.equal(pushed.status, 0, pushed.stderr + pushed.stdout);
  assert.equal(git("rev-parse", "refs/remotes/origin/integrity-pin"), head);
  manifest.packageManager = `pnpm@11.28.11+sha512.${"0".repeat(128)}`;
  await put("package.json", JSON.stringify(manifest));
  const incorrect = commit();
  const mismatched = run("git", [
    "push",
    "origin",
    `${incorrect}:refs/heads/wrong-integrity`,
  ]);
  assert.equal(mismatched.status, 1);
  assert.match(
    mismatched.stderr,
    /Cached pnpm@11\.28\.11 integrity does not match/,
  );
  assert.doesNotMatch(mismatched.stdout, /Pre-push: full regression/);
  env.COREPACK_HOME = path.join(temporary, "empty-corepack");
  const missing = run("git", [
    "push",
    "origin",
    `${head}:refs/heads/missing-pin`,
  ]);
  assert.equal(missing.status, 1);
  assert.match(
    missing.stderr,
    /Cache metadata unavailable for pnpm@11\.28\.11/,
  );
  assert.ok(
    missing.stderr.includes(
      `corepack install --global ${JSON.parse(git("show", `${head}:package.json`)).packageManager}`,
    ),
  );
});

test("stale lockfiles report the pnpm code and a lockfile regeneration command", async (t) => {
  const { root, put, commit, run } = await fixture(t);
  const manifest = JSON.parse(
    await readFile(path.join(root, "package.json"), "utf8"),
  );
  manifest.dependencies = { "fixture-stale-dependency": "1.0.0" };
  await put("package.json", JSON.stringify(manifest));
  const head = commit();
  const pushed = run("git", [
    "push",
    "origin",
    `${head}:refs/heads/stale-lockfile`,
  ]);
  assert.equal(pushed.status, 1);
  assert.match(
    pushed.stderr,
    /\(ERR_PNPM_OUTDATED_LOCKFILE\).*Regenerate pnpm-lock.yaml/,
  );
  assert.match(
    pushed.stderr,
    /install --lockfile-only --no-frozen-lockfile --ignore-scripts --ignore-pnpmfile/,
  );
  assert.doesNotMatch(
    pushed.stderr,
    /prepare the cache|fixture-stale-dependency/,
  );
  delete manifest.dependencies;
  await put("package.json", JSON.stringify(manifest));
  await put(
    "pnpm-lock.yaml",
    "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: false\n  excludeLinksFromLockfile: false\nimporters:\n  .: {}\n",
  );
  const mismatched = commit();
  const mismatch = run("git", [
    "push",
    "origin",
    `${mismatched}:refs/heads/stale-settings`,
  ]);
  assert.equal(mismatch.status, 1);
  assert.match(
    mismatch.stderr,
    /\(ERR_PNPM_LOCKFILE_CONFIG_MISMATCH\).*Regenerate pnpm-lock.yaml/,
  );
  assert.match(mismatch.stderr, /--lockfile-only --no-frozen-lockfile/);
});

test("offline install uses the outgoing pnpm workspace settings with a matching lockfile", async (t) => {
  const repo = await fixture(t);
  const { env, git, put, commit, run, remotePath, root, scratch, workspace } =
    repo;
  await put(
    "pnpm-workspace.yaml",
    "packages:\n  - '../../outside-workspace'\nautoInstallPeers: false\nengineStrict: true\n",
  );
  env.PNPM_CONFIG_WORKSPACE_DIR = root;
  const lockfile = run("fnm", [
    "exec",
    "--using=22.23.1",
    "--",
    "corepack",
    "pnpm@11.28.11",
    "install",
    "--lockfile-only",
    "--lockfile=true",
    "--no-frozen-lockfile",
    "--offline",
    "--ignore-scripts",
    "--ignore-pnpmfile",
  ]);
  assert.equal(lockfile.status, 0, lockfile.stdout + lockfile.stderr);
  const head = commit();
  assert.match(
    git("show", `${head}:pnpm-lock.yaml`),
    /autoInstallPeers: false/,
  );
  await installFixtureLauncher(repo);
  await put("pnpm-workspace.yaml", "autoInstallPeers: true\n");
  await put("../pnpm-workspace.yaml", "autoInstallPeers: true\n");
  await mkdir(path.join(scratch, "outside-workspace"));
  await writeFile(
    path.join(scratch, "outside-workspace/package.json"),
    '{"name":"outside-probe","engines":{"node":"1.0.0"}}\n',
  );
  env.PNPM_CONFIG_WORKSPACE_DIR = workspace;
  const destination = "refs/heads/workspace-settings";
  const pushed = run("git", ["push", "origin", `${head}:${destination}`]);
  assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);
  assert.equal(git("--git-dir", remotePath, "rev-parse", destination), head);
});

test("a workspace setting cannot disable the frozen outgoing lockfile", async (t) => {
  const repo = await fixture(t);
  const { git, put, commit, run, remotePath } = repo;
  await put(
    "pnpm-workspace.yaml",
    "lockfile: false\nautoInstallPeers: false\n",
  );
  await put(
    "pnpm-lock.yaml",
    "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\nimporters:\n  .: {}\n",
  );
  const head = commit();
  await installFixtureLauncher(repo);
  const destination = "refs/heads/disabled-lockfile";
  const pushed = run("git", ["push", "origin", `${head}:${destination}`]);
  assert.equal(pushed.status, 1, pushed.stdout + pushed.stderr);
  assert.match(pushed.stderr, /ERR_PNPM_LOCKFILE_CONFIG_MISMATCH/);
  assert.doesNotMatch(pushed.stdout, /fixture full regression/);
  assert.equal(
    run("git", [
      "--git-dir",
      remotePath,
      "show-ref",
      "--verify",
      "--quiet",
      destination,
    ]).status,
    1,
  );
});

test("a branch lockfile cannot replace or merge into the canonical outgoing lockfile", async (t) => {
  const repo = await fixture(t);
  const { git, put, commit, run, remotePath } = repo;
  const lockfile = (autoInstallPeers) =>
    `lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: ${autoInstallPeers}\n  excludeLinksFromLockfile: false\nimporters:\n  .: {}\n`;
  await put(
    "pnpm-workspace.yaml",
    "gitBranchLockfile: true\nlockfileDir: redirected-lock\n",
  );
  await put("pnpm-lock.yaml", lockfile(false));
  await put("pnpm-lock.fixture.yaml", lockfile(true));
  const stale = commit();
  await put(
    "pnpm-workspace.yaml",
    "gitBranchLockfile: false\nmergeGitBranchLockfiles: true\n",
  );
  await put("pnpm-lock.yaml", lockfile(true));
  await put("pnpm-lock.fixture.yaml", "[invalid yaml\n");
  const valid = commit();
  await installFixtureLauncher(repo);
  const destination = "refs/heads/branch-lockfile";
  const pushed = run("git", ["push", "origin", `${stale}:${destination}`]);
  assert.equal(pushed.status, 1, pushed.stdout + pushed.stderr);
  assert.match(pushed.stderr, /ERR_PNPM_LOCKFILE_CONFIG_MISMATCH/);
  assert.match(pushed.stderr, /--lockfile-dir=\. install --lockfile-only/);
  assert.doesNotMatch(pushed.stdout, /fixture full regression/);
  assert.equal(
    run("git", [
      "--git-dir",
      remotePath,
      "show-ref",
      "--verify",
      "--quiet",
      destination,
    ]).status,
    1,
  );
  const merged = run("git", ["push", "origin", `${valid}:${destination}`]);
  assert.equal(merged.status, 0, merged.stdout + merged.stderr);
  assert.equal(git("--git-dir", remotePath, "rev-parse", destination), valid);
});

test("the hook preserves a committed symlink when the source config disables symlinks", async (t) => {
  const repo = await fixture(t);
  const { root, git, put, commit, run, remotePath } = repo;
  await put("fixture-target.txt", "symlink target\n");
  await symlink("fixture-target.txt", path.join(root, "fixture-link.txt"));
  const script = "scripts/maintenance/health-check.mjs";
  await put(
    script,
    `${await readFile(path.join(root, script), "utf8")}
import { lstatSync } from 'node:fs';
if (!lstatSync('fixture-link.txt').isSymbolicLink() || readFileSync('fixture-link.txt', 'utf8') !== 'symlink target\\n') process.exit(10);
`,
  );
  const head = commit();
  assert.match(git("ls-tree", head, "--", "fixture-link.txt"), /^120000 blob/);
  git("config", "core.symlinks", "false");
  await installFixtureLauncher(repo);
  const destination = "refs/heads/committed-symlink";
  const pushed = run("git", ["push", "origin", `${head}:${destination}`]);
  assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);
  assert.equal(git("--git-dir", remotePath, "rev-parse", destination), head);
  assert.equal(git("config", "--get", "core.symlinks"), "false");
});

test("ignored references outside instructions and directory links keep only the selected contents", async (t) => {
  const { root, git, put, commit, run } = await fixture(t);
  await put("instructions/local/nested/unrelated.md", "Do not copy\n");
  await put("instructions/local/empty/unrelated.md", "Do not copy\n");
  await put("local-assets/reference.json", '{"expected":true}\n');
  await put(
    "local-assets/reference.md",
    "# Local reference\n\n[Optional detail](optional.md)\n",
  );
  await put("local-assets/unrelated.json", "{}\n");
  await put(
    ".gitignore",
    `${await readFile(path.join(root, ".gitignore"), "utf8")}/local-assets/\n`,
  );
  await put(
    "README.md",
    "See `.ai/instructions/local/canonical.md`, [Routed directory](/instructions/local/nested), [Directory without routed files](/instructions/local/empty/), [Local reference](/local-assets/reference.json), and [Local heading](/local-assets/reference.md#local-reference).\n",
  );
  const script = "scripts/maintenance/health-check.mjs";
  await put(
    script,
    `${await readFile(path.join(root, script), "utf8")}
import { readdirSync } from 'node:fs';
if (readdirSync('instructions/local/nested').join() !== 'details.md') process.exit(6);
if (readdirSync('instructions/local/empty').length !== 0) process.exit(7);
if (readdirSync('local-assets').sort().join() !== 'reference.json,reference.md') process.exit(8);
if (!JSON.parse(readFileSync('local-assets/reference.json', 'utf8')).expected) process.exit(9);
if (!readFileSync('local-assets/reference.md', 'utf8').includes('# Local reference')) process.exit(10);
`,
  );
  const head = commit();
  const pushed = run("git", [
    "push",
    "origin",
    `${head}:refs/heads/directories`,
  ]);
  assert.equal(pushed.status, 0, pushed.stderr + pushed.stdout);
  assert.equal(git("rev-parse", "refs/remotes/origin/directories"), head);
});

async function installFixtureLauncher({ root, run }) {
  await mkdir(path.join(root, ".husky"));
  await copyFile(
    path.join(workflowRoot, ".husky/pre-push"),
    path.join(root, ".husky/pre-push"),
  );
  for (const name of ["pre-push.mjs", "verification-context.mjs"]) {
    const relative = `scripts/maintenance/${name}`;
    await copyFile(
      path.join(workflowRoot, relative),
      path.join(root, relative),
    );
  }
  await symlink(
    path.join(workflowRoot, "node_modules"),
    path.join(root, "node_modules"),
  );
  const husky = run(process.execPath, [
    path.join(workflowRoot, "node_modules/husky/bin.js"),
  ]);
  assert.equal(husky.status, 0, husky.stderr);
}

test("the real Git push checks the outgoing commit and preserves a dirty checkout", async (t) => {
  const repo = await fixture(t);
  const { root, git, put, commit, run, remotePath, scratch } = repo;
  const good = commit();
  await put("status.txt", "fail");
  const bad = commit();
  await installFixtureLauncher(repo);
  await put(
    "package.json",
    JSON.stringify({
      packageManager: "yarn@4.0.0",
      type: "module",
      scripts: { "health:push": "exit 0" },
    }),
  );
  await put("status.txt", "pass");
  await put("staged.txt", "staged");
  git("add", "staged.txt");
  const before = [
    git("status", "--porcelain"),
    git("diff"),
    git("diff", "--cached"),
    git("symbolic-ref", "HEAD"),
  ];
  const rejected = run("git", [
    "push",
    "origin",
    `${good}:refs/heads/duplicate-a`,
    `${good}:refs/heads/duplicate-b`,
    `${bad}:refs/heads/fixture`,
  ]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, new RegExp(`FAIL pre-push ${bad}`));
  assert.match(rejected.stdout + rejected.stderr, /fixture full regression/);
  assert.equal(
    (rejected.stdout + rejected.stderr).split(`checking ${good}`).length - 1,
    1,
  );
  assert.equal(
    run("git", [
      "--git-dir",
      remotePath,
      "rev-parse",
      "--verify",
      "refs/heads/fixture",
    ]).status,
    128,
  );

  const pushed = run("git", ["push", "origin", `${good}:refs/heads/fixture`]);
  assert.equal(pushed.status, 0, pushed.stderr || pushed.stdout);
  assert.match(pushed.stdout + pushed.stderr, /fixture full regression/);
  assert.equal(
    git("--git-dir", remotePath, "rev-parse", "refs/heads/fixture"),
    good,
  );
  assert.deepEqual(
    [
      git("status", "--porcelain"),
      git("diff"),
      git("diff", "--cached"),
      git("symbolic-ref", "HEAD"),
    ],
    before,
  );
  assert.equal(
    git("worktree", "list", "--porcelain")
      .split(/\n/)
      .filter((line) => line.startsWith("worktree ")).length,
    1,
  );
  assert.deepEqual(
    (await readdir(scratch)).filter((file) => file.startsWith("ai-pre-push-")),
    [],
  );
  for (const [branch, manifest] of [
    ["dirty-json", "{incomplete\n"],
    ["dirty-exports", '{"name":"prettier","exports":{".":"./unused.js"}}\n'],
  ]) {
    await put("package.json", manifest);
    const ref = `refs/heads/${branch}`;
    const dirtySource = run("git", ["push", "origin", `${good}:${ref}`]);
    assert.equal(
      dirtySource.status,
      0,
      dirtySource.stdout + dirtySource.stderr,
    );
    assert.equal(git("--git-dir", remotePath, "rev-parse", ref), good);
    assert.equal(
      await readFile(path.join(root, "package.json"), "utf8"),
      manifest,
    );
  }
  assert.ok(
    !(await readdir(path.join(root, ".git"))).some((file) =>
      file.startsWith("ai-pre-push-"),
    ),
  );
  await put("package.json", '{"packageManager":"yarn@4.0.0"}\n');
  await rm(path.join(root, "node_modules"));
  const missingBootstrap = run("git", [
    "push",
    "origin",
    `${good}:refs/heads/missing-bootstrap`,
  ]);
  assert.equal(missingBootstrap.status, 1);
  assert.match(
    missingBootstrap.stderr,
    /Pre-push bootstrap files or dependencies are missing/,
  );
  assert.match(
    missingBootstrap.stderr,
    /install --frozen-lockfile --ignore-scripts/,
  );
  assert.doesNotMatch(
    missingBootstrap.stderr + missingBootstrap.stdout,
    /checking [a-f0-9]{40}/,
  );
});

test("an empty Corepack cache reports the exact manual pnpm seeding command", async (t) => {
  const repo = await fixture(t);
  const { temporary, env, commit, run, remotePath } = repo;
  const head = commit();
  await installFixtureLauncher(repo);
  env.COREPACK_HOME = path.join(temporary, "missing-corepack");
  await mkdir(env.COREPACK_HOME);
  const destination = "refs/heads/missing-pnpm";
  const pushed = run("git", ["push", "origin", `${head}:${destination}`]);
  assert.equal(pushed.status, 1, pushed.stdout + pushed.stderr);
  assert.match(
    pushed.stderr,
    /COREPACK_ENABLE_NETWORK=1 corepack install --global pnpm@11\.28\.11/,
  );
  assert.doesNotMatch(pushed.stdout + pushed.stderr, /fixture full regression/);
  assert.equal(
    run("git", [
      "--git-dir",
      remotePath,
      "show-ref",
      "--verify",
      "--quiet",
      destination,
    ]).status,
    1,
  );
  await assert.rejects(
    readFile(path.join(env.COREPACK_HOME, "v1/pnpm/11.28.11/.corepack")),
    { code: "ENOENT" },
  );
});

test("a dirty health script cannot block verification of its committed version", async (t) => {
  const repo = await fixture(t);
  const { git, put, commit, run, remotePath, root } = repo;
  const head = commit();
  await installFixtureLauncher(repo);
  const healthScript = "scripts/maintenance/health-check.mjs";
  const unfinished = "export const unfinished = (\n";
  await put(healthScript, unfinished);
  const destination = "refs/heads/dirty-health";
  const pushed = run("git", ["push", "origin", `${head}:${destination}`]);
  assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);
  assert.equal(git("--git-dir", remotePath, "rev-parse", destination), head);
  assert.equal(
    await readFile(path.join(root, healthScript), "utf8"),
    unfinished,
  );
});

test("offline setup keeps install output in the detached checkout despite external config", async (t) => {
  const repo = await fixture(t);
  const { root, temporary, env, put, git, commit, run, remotePath } = repo;
  for (const name of ["package.json", "pnpm-lock.yaml"]) {
    await copyFile(path.join(workflowRoot, name), path.join(root, name));
  }
  const healthScript = "scripts/maintenance/health-check.mjs";
  await put(
    healthScript,
    `${await readFile(path.join(root, healthScript), "utf8")}\nawait import('prettier');\n`,
  );
  const head = commit();
  await installFixtureLauncher(repo);
  const outputs = ["MODULES_DIR", "VIRTUAL_STORE_DIR", "BIN"];
  for (const output of outputs) {
    const directory = path.join(temporary, output);
    await mkdir(directory);
    await writeFile(path.join(directory, "keep"), "unchanged\n");
    env[`PNPM_CONFIG_${output}`] = directory;
  }
  const destination = "refs/heads/isolated-install";
  const pushed = run("git", ["push", "origin", `${head}:${destination}`]);
  for (const output of outputs) {
    assert.deepEqual(await readdir(path.join(temporary, output)), ["keep"]);
    assert.equal(
      await readFile(path.join(temporary, output, "keep"), "utf8"),
      "unchanged\n",
    );
  }
  assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);
  assert.equal(git("--git-dir", remotePath, "rev-parse", destination), head);
});

test("Git replacements resolve the source expression and cannot alter verification", async (t) => {
  const repo = await fixture(t);
  const { env, git, put, commit, run, remotePath } = repo;
  delete env.GIT_NO_REPLACE_OBJECTS;
  delete env.GIT_REPLACE_REF_BASE;
  const good = commit();
  const goodTree = git("rev-parse", `${good}^{tree}`);
  await put("status.txt", "fail");
  const head = commit();
  const badTree = git("rev-parse", `${head}^{tree}`);
  const sourceParent = git("commit-tree", goodTree, "-m", "replacement parent");
  const sourceHead = git(
    "commit-tree",
    badTree,
    "-p",
    sourceParent,
    "-m",
    "replacement head",
  );
  const failingParent = git(
    "commit-tree",
    badTree,
    "-m",
    "failing replacement parent",
  );
  git("replace", head, sourceHead);
  git("replace", sourceParent, failingParent);
  assert.equal(git("rev-parse", "HEAD^"), sourceParent);
  await installFixtureLauncher(repo);
  const destination = "refs/heads/replacement-source";
  const pushed = run("git", ["push", "origin", `HEAD^:${destination}`]);
  assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);
  assert.match(pushed.stdout, new RegExp(`PASS pre-push ${sourceParent}`));
  assert.equal(
    git("--git-dir", remotePath, "rev-parse", destination),
    sourceParent,
  );
  assert.equal(
    git("--git-dir", remotePath, "show", `${destination}:status.txt`),
    "pass",
  );

  env.GIT_NO_REPLACE_OBJECTS = "1";
  const original = "refs/heads/original-source";
  const disabled = run("git", ["push", "origin", `HEAD^:${original}`]);
  assert.equal(disabled.status, 0, disabled.stdout + disabled.stderr);
  assert.match(disabled.stdout, new RegExp(`PASS pre-push ${good}`));
  assert.equal(git("--git-dir", remotePath, "rev-parse", original), good);
});

test("an already-current push skips verification of unrelated HEAD", async (t) => {
  const repo = await fixture(t);
  const { git, put, commit, run } = repo;
  const good = commit();
  git("branch", "checked", good);
  await put("status.txt", "fail");
  const bad = commit();
  await installFixtureLauncher(repo);
  git("push", "origin", "checked");
  const current = run("git", ["push", "origin", "checked"]);
  assert.equal(current.status, 0, current.stdout + current.stderr);
  assert.doesNotMatch(
    current.stdout + current.stderr,
    /Pre-push: checking|fixture (static health|full regression)/,
  );
  const direct = run(process.execPath, ["scripts/maintenance/pre-push.mjs"]);
  assert.equal(direct.status, 1, direct.stdout + direct.stderr);
  assert.match(direct.stderr, new RegExp(`FAIL pre-push ${bad}`));
  assert.match(direct.stdout, /fixture full regression/);
});

test("missing runtime and an empty package store fail with offline recovery instructions", async (t) => {
  const { temporary, git, put, commit, root, env, run } = await fixture(t);
  await put(".node-version", "99.0.0\n");
  const missingRuntime = commit();
  const runtime = run("git", [
    "push",
    "origin",
    `${missingRuntime}:refs/heads/fixture`,
  ]);
  assert.equal(runtime.status, 1);
  assert.match(runtime.stderr, /fnm install 99\.0\.0/);
  await put(".node-version", "22.23.1\n");
  for (const name of ["package.json", "pnpm-lock.yaml"])
    await copyFile(path.join(workflowRoot, name), path.join(root, name));
  env.PNPM_CONFIG_STORE_DIR = path.join(temporary, "empty-store");
  const missingPackage = commit();
  const packages = run("git", [
    "push",
    "origin",
    `${missingPackage}:refs/heads/fixture`,
  ]);
  assert.equal(packages.status, 1);
  assert.match(
    packages.stderr,
    /Offline setup failed.*\n.*\n.*pnpm@11\.28\.11.*install --frozen-lockfile --ignore-scripts/,
  );
  assert.equal(
    git("worktree", "list", "--porcelain")
      .split(/\n/)
      .filter((line) => line.startsWith("worktree ")).length,
    1,
  );
});

test("a real push accepts an exact Node pin with a v prefix", async (t) => {
  const { git, put, commit, run, remotePath } = await fixture(t);
  await put(".node-version", "v22.23.1\n");
  const head = commit();
  const target = "refs/heads/node-pin";
  const pushed = run("git", ["push", "origin", `${head}:${target}`]);
  assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);
  assert.equal(git("--git-dir", remotePath, "rev-parse", target), head);
});

test("offline verification installs development dependencies under production config", async (t) => {
  const { root, env, put, commit, run } = await fixture(t);
  for (const name of ["package.json", "pnpm-lock.yaml"]) {
    await copyFile(path.join(workflowRoot, name), path.join(root, name));
  }
  const healthScript = "scripts/maintenance/health-check.mjs";
  await put(
    healthScript,
    `${await readFile(path.join(root, healthScript), "utf8")}
await import('prettier');
await import('smol-toml');
`,
  );
  env.PNPM_CONFIG_PRODUCTION = "true";
  const head = commit();
  const pushed = run("git", [
    "push",
    "origin",
    `${head}:refs/heads/production-config`,
  ]);
  assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);
  assert.match(pushed.stdout, new RegExp(`PASS pre-push ${head}`));
});

test("offline setup blocks Git cache misses and keeps dependency executables off the check path", async (t) => {
  const repo = await fixture(t);
  const { temporary, root, env, git, put, commit, run } = repo;
  const dependency = path.join(temporary, "package");
  await mkdir(dependency);
  git("-C", dependency, "init", "-q");
  await writeFile(
    path.join(dependency, "package.json"),
    JSON.stringify({
      name: "fixture-dep",
      version: "1.0.0",
      bin: { fnm: "bin.cjs", node: "bin.cjs", pnpm: "bin.cjs" },
    }),
  );
  await writeFile(
    path.join(dependency, "bin.cjs"),
    '#!/usr/bin/env node\nconsole.error("Unexpected fixture executable");\nprocess.exit(67);\n',
  );
  git("-C", dependency, "add", "package.json", "bin.cjs");
  git("-C", dependency, "commit", "-qm", "Git dependency fixture");
  const dependencyCommit = git("-C", dependency, "rev-parse", "HEAD");
  const url = pathToFileURL(dependency).href;
  const specifier = `git+${url}#${dependencyCommit}`;
  const key = `fixture-dep@${specifier}`;
  await put(
    "package.json",
    JSON.stringify({
      packageManager: "pnpm@11.28.11",
      dependencies: { "fixture-dep": specifier },
    }),
  );
  await put(
    "pnpm-lock.yaml",
    JSON.stringify({
      lockfileVersion: "9.0",
      settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
      importers: {
        ".": {
          dependencies: { "fixture-dep": { specifier, version: specifier } },
        },
      },
      packages: {
        [key]: {
          resolution: { commit: dependencyCommit, repo: url, type: "git" },
          version: "1.0.0",
          hasBin: true,
        },
      },
      snapshots: { [key]: {} },
    }),
  );
  env.PNPM_CONFIG_STORE_DIR = ".fixture-store";
  env.GIT_ALLOW_PROTOCOL = "file";
  env.PNPM_CONFIG_GLOBAL_PNPMFILE = path.join(temporary, "global-pnpmfile.cjs");
  const marker = path.join(temporary, "pnpmfile-ran");
  await writeFile(
    env.PNPM_CONFIG_GLOBAL_PNPMFILE,
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`,
  );
  const healthScript = "scripts/maintenance/health-check.mjs";
  await put(
    healthScript,
    `${await readFile(path.join(root, healthScript), "utf8")}
import { existsSync } from 'node:fs';
if (['fnm', 'node', 'pnpm'].some((name) => !existsSync('node_modules/.bin/' + name))) throw new Error('Fixture executables are missing');
if (process.version !== 'v22.23.1') throw new Error('Unexpected Node runtime: ' + process.version);
`,
  );
  const head = commit();
  await installFixtureLauncher(repo);
  const missing = run("git", [
    "push",
    "origin",
    `${head}:refs/heads/cache-test`,
  ]);
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(missing.stderr, /Offline setup failed/);
  const seed = path.join(temporary, "seed");
  await mkdir(seed);
  for (const name of ["package.json", "pnpm-lock.yaml"]) {
    await copyFile(path.join(root, name), path.join(seed, name));
  }
  const seeded = run(
    "fnm",
    [
      "exec",
      "--using=22.23.1",
      "--",
      "corepack",
      "pnpm@11.28.11",
      "--ignore-workspace",
      "install",
      `--store-dir=${path.join(root, env.PNPM_CONFIG_STORE_DIR)}`,
      "--offline",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--ignore-pnpmfile",
    ],
    seed,
  );
  assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
  await put("package.json", "{incomplete\n");
  const cached = run("git", [
    "push",
    "origin",
    `${head}:refs/heads/cache-test`,
  ]);
  assert.equal(cached.status, 0, cached.stdout + cached.stderr);
  assert.equal(git("rev-parse", "refs/remotes/origin/cache-test"), head);
  assert.ok(!(await readdir(temporary)).includes(path.basename(marker)));
});

test("the hook rejects outgoing checkout filters before Git runs them", async (t) => {
  const repo = await fixture(t);
  const { temporary, git, put, commit, run, env, remotePath, scratch } = repo;
  await put(".gitattributes", "status.txt filter=fixture\n");
  const unchanged = commit();
  await put("status.txt", "fail");
  const head = commit();
  await put(".gitattributes", "# Working copy has no filter\n");
  await installFixtureLauncher(repo);
  env.FIXTURE_FILTER_MARKER = path.join(temporary, "filter-ran");
  git(
    "config",
    "filter.fixture.smudge",
    'printf ran > "$FIXTURE_FILTER_MARKER" && printf pass',
  );
  const destination = "refs/heads/filtered";
  const pushed = run("git", ["push", "origin", `${head}:${destination}`]);
  assert.equal(pushed.status, 1, pushed.stdout + pushed.stderr);
  assert.match(pushed.stderr, /Checkout attribute filter.*status\.txt/);
  assert.ok(!(await readdir(temporary)).includes("filter-ran"));
  assert.equal(
    run("git", [
      "--git-dir",
      remotePath,
      "show-ref",
      "--verify",
      "--quiet",
      destination,
    ]).status,
    1,
  );
  assert.deepEqual(await readdir(scratch), []);
  git("config", "--unset", "filter.fixture.smudge");
  git("config", "filter.fixture.required", "false");
  const allowed = run("git", ["push", "origin", `${unchanged}:${destination}`]);
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.equal(
    git("--git-dir", remotePath, "rev-parse", destination),
    unchanged,
  );
});

test("the hook rejects a tracked dependency directory symlink before setup", async (t) => {
  const { root, temporary, commit, run, scratch } = await fixture(t);
  const external = path.join(temporary, "other-dependencies");
  await mkdir(external);
  await writeFile(path.join(external, "keep"), "unchanged\n");
  await symlink(external, path.join(root, "node_modules"));
  const head = commit();
  const pushed = run("git", [
    "push",
    "origin",
    `${head}:refs/heads/linked-dependencies`,
  ]);
  assert.equal(pushed.status, 1, pushed.stdout + pushed.stderr);
  assert.match(pushed.stderr, /Outgoing commit tracks node_modules/);
  assert.deepEqual(await readdir(external), ["keep"]);
  assert.equal(
    await readFile(path.join(external, "keep"), "utf8"),
    "unchanged\n",
  );
  assert.deepEqual(await readdir(scratch), []);
});

test("symlinked local instructions and tracked collisions are rejected during selection", async (t) => {
  const { temporary, root, git, put, commit } = await fixture(t);
  await put(
    ".gitignore",
    `${await readFile(path.join(root, ".gitignore"), "utf8")}/.prettierignore\n`,
  );
  commit();
  const checkout = path.join(temporary, "candidate");
  git("worktree", "add", "--detach", checkout);
  const collect = () =>
    localInstructionContext({
      root,
      checkout,
      stderr() {},
      git: async (cwd, args) => {
        const response = spawnSync("git", args, { cwd, encoding: "utf8" });
        return result(response.stdout, response.status);
      },
    });
  assert.deepEqual(
    [...(await collect())].map(([file]) => file),
    [
      "instructions/index.md",
      "instructions/local/test.md",
      "instructions/local/canonical.md",
      "instructions/local/literal.md",
      "instructions/local/nested/details.md",
    ],
  );
  await rm(path.join(root, "instructions/local/nested"), { recursive: true });
  await symlink(temporary, path.join(root, "instructions/local/nested"));
  await assert.rejects(collect, /Unsafe or conflicting instruction path/);
  await rm(path.join(root, "instructions/local/nested"));
  await put("instructions/local/nested/details.md", "fixture instructions\n");
  await put(
    "instructions/local/test.md",
    "[Parent traversal](nested/../nested/details.md)\n",
  );
  assert.ok((await collect()).has("instructions/local/nested/details.md"));
  await symlink(temporary, path.join(root, "instructions/local/alias"));
  for (const reference of [
    "[Elided link](alias/../nested/details.md)\n",
    "[Elided absolute link](/instructions/local/alias/../nested/details.md)\n",
    "See `.ai/instructions/local/alias/../nested/details.md`.\n",
  ]) {
    await put("instructions/local/test.md", reference);
    await assert.rejects(collect, /Unsafe or conflicting instruction path/);
  }
  await put("instructions/local/test.md", "[Excluded](.env.fixture)\n");
  await put("instructions/local/.env.fixture", "fixture data\n");
  await assert.rejects(collect, /Excluded path/);
  await put(
    "instructions/local/test.md",
    "[Local formatter settings](/.prettierignore)\n",
  );
  await put(".prettierignore", "# local formatter settings\n");
  await assert.rejects(collect, /Excluded path/);
  await put("instructions/local/test.md", "[Restore](nested/details.md)\n");
  await mkdir(path.join(checkout, "instructions"), { recursive: true });
  await writeFile(path.join(checkout, "instructions/index.md"), "tracked\n");
  git("-C", checkout, "add", "-f", "instructions/index.md");
  await assert.rejects(collect, /Outgoing commit tracks local instruction/);
  assert.equal(
    await readFile(path.join(checkout, "instructions/index.md"), "utf8"),
    "tracked\n",
  );
});

test("parent-index isolation is checked in the source workspace", async (t) => {
  const { workspace, git, put, commit, run } = await fixture(t, {
    parent: true,
  });
  const head = commit();
  await put("../.gitignore", "/.ai/\n");
  const object = git("-C", workspace, "hash-object", "-w", ".ai/README.md");
  git(
    "-C",
    workspace,
    "update-index",
    "--add",
    "--cacheinfo",
    `100644,${object},.ai/README.md`,
  );
  assert.equal(git("-C", workspace, "ls-files", "--", ".ai"), ".ai/README.md");
  const rejected = run("git", ["push", "origin", `${head}:refs/heads/fixture`]);
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
  assert.match(rejected.stderr, /parent tracks \.ai paths/);
  assert.doesNotMatch(
    rejected.stderr + rejected.stdout,
    /checking [a-f0-9]{40}/,
  );
});

test("deletion-only pushes run static health and direct invocation verifies HEAD in full", async (t) => {
  const { temporary, git, commit, run } = await fixture(t);
  const head = commit();
  git("push", "origin", `${head}:refs/heads/fixture`);
  const deletion = run("git", ["push", "origin", "--delete", "fixture"]);
  assert.equal(deletion.status, 0, deletion.stderr);
  assert.match(deletion.stdout, /fixture static health/);
  assert.doesNotMatch(deletion.stdout, /fixture full regression/);
  const absent = run("git", ["push", "origin", ":refs/heads/fixture"]);
  assert.equal(absent.status, 0, absent.stderr);
  assert.match(absent.stdout, /fixture static health/);
  const direct = run(process.execPath, [
    path.join(temporary, "fixture-hook.mjs"),
  ]);
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(direct.stdout, /fixture full regression/);
  assert.match(direct.stdout, new RegExp(`PASS pre-push ${head}`));
});

test("a symlinked runtime pin is rejected before tool setup", async (t) => {
  const { root, temporary, put, commit, run } = await fixture(t);
  await put("../alternate-node", "22.23.1\n");
  await rm(path.join(root, ".node-version"));
  await symlink(
    path.join(temporary, "workspace/alternate-node"),
    path.join(root, ".node-version"),
  );
  const head = commit();
  const pushed = run("git", ["push", "origin", `${head}:refs/heads/pins`]);
  assert.equal(pushed.status, 1);
  assert.match(pushed.stderr, /tracked regular file: \.node-version/);
});

test(
  "interrupting an in-flight check cleans up the detached checkout",
  { timeout: 20000 },
  async (t) => {
    const repo = await fixture(t);
    const { root, env, scratch, git, put, commit } = repo;
    await put("status.txt", "wait");
    commit();
    await installFixtureLauncher(repo);
    const marker = path.join(scratch, "check-started");
    const child = spawn(
      process.execPath,
      ["scripts/maintenance/pre-push.mjs"],
      {
        cwd: root,
        env: { ...env, CHECK_STARTED: marker },
        stdio: ["ignore", "ignore", "ignore"],
      },
    );
    const closed = once(child, "close");
    t.after(() => child.kill());
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await readdir(scratch)).includes("check-started")) break;
      await delay(100);
    }
    assert.equal(await readFile(marker, "utf8"), "ready");
    assert.equal(child.kill("SIGTERM"), true);
    assert.deepEqual(await closed, [1, null]);
    assert.equal(
      git("worktree", "list", "--porcelain")
        .split("\n")
        .filter((line) => line.startsWith("worktree ")).length,
      1,
    );
    assert.deepEqual(
      (await readdir(scratch)).filter((file) =>
        file.startsWith("ai-pre-push-"),
      ),
      [],
    );
  },
);
