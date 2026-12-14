import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const read = (relativePath) => readFile(path.join(root, relativePath), "utf8");
test("the change skill uses progressive disclosure", async () => {
  const [skill, plan, review, metadata] = await Promise.all([
    read(".agents/skills/create-plan/SKILL.md"),
    read(".agents/skills/create-plan/references/plan-template.md"),
    read("instructions/shared/plan-review.md"),
    read(".agents/skills/create-plan/agents/openai.yaml"),
  ]);

  assert.match(skill, /^---\nname: create-plan\ndescription: .+\n---/);
  assert.match(skill, /references\/plan-template\.md/);
  assert.doesNotMatch(skill, /## Implement safely|## Review controlled work/);
  assert.match(plan, /## Tasks and Progress/);
  assert.match(plan, /## Execution Environment/);
  assert.match(skill, /current checkout or\s+requires a worktree/);
  assert.match(
    skill,
    /inspect effective\s+configuration at each\s+consuming boundary/,
  );
  assert.match(
    skill,
    /does not authorize `\$worktree-setup`, task-resource\s+initialization/,
  );
  assert.match(
    plan,
    /generated filename stem must contain 2–4 meaningful\s+words/i,
  );
  assert.match(review, /Review the actual Git diff/);
  assert.match(metadata, /\$create-plan/);
});

test("saved plans offer the next command for their execution venue", async () => {
  const plan = await read(
    ".agents/skills/create-plan/references/plan-template.md",
  );
  const [, currentCheckout, worktree] = plan.split(
    /^### (?:Current checkout|Worktree)\n/m,
  );

  assert.ok(currentCheckout && worktree, "Both venues need a handoff");
  assert.match(currentCheckout, /^\/goal Implement <exact-plan-path>\./m);
  assert.doesNotMatch(currentCheckout, /^\$worktree-setup\b/m);
  assert.match(
    worktree,
    /^\$worktree-setup plan: <source-relative-plan-path>$/m,
  );
  assert.doesNotMatch(worktree, /^\/goal\b/m);
});

test("current-checkout validation stays with the existing development setup", async () => {
  const [testing, devices, resources, plan] = await Promise.all([
    read("instructions/shared/testing.md"),
    read("instructions/mobile/virtual-devices.md"),
    read("instructions/shared/task-resources.md"),
    read(".agents/skills/create-plan/references/plan-template.md"),
  ]);

  assert.match(
    testing,
    /Use the current checkout for implementation and validation/,
  );
  assert.match(testing, /a required check as blocked if it needs isolation/);
  assert.match(
    testing,
    /existing seed or fixture setup and verify sign-in with a synthetic test account/,
  );
  assert.match(
    testing,
    /`CREATE_SEEDED_TEST_DATABASE` or `SKIP_TEST_DATABASE` as a standalone reply/,
  );
  assert.match(
    testing,
    /explicitly authorizes isolation for that check, keep the\s+selected checkout/,
  );
  assert.match(
    devices,
    /current-checkout execution, including saved plans, use an existing/,
  );
  assert.match(devices, /In tracked worktree execution, use dedicated devices/);
  assert.match(
    resources,
    /devices used in place stay outside the manifest and task cleanup/,
  );
  assert.match(
    plan,
    /instructions\/shared\/testing\.md#environment-requirements/,
  );
});

test("brainstorm keeps recaps and follow-ups read-only and guards handoffs", async () => {
  const [skill, metadata, readme] = await Promise.all([
    read(".agents/skills/brainstorm/SKILL.md"),
    read(".agents/skills/brainstorm/agents/openai.yaml"),
    read("README.md"),
  ]);

  const recap = skill.match(/^## RECAP\n([\s\S]+?)(?=^## )/m)?.[1] ?? "";
  assert.match(recap, /`RECAP` or a plain-language recap request at any point/);
  assert.match(recap, /in chat/);
  assert.match(recap, /Continue brainstorming after the recap/);
  assert.match(
    skill,
    /Answer questions and incorporate clarifications even after offering a handoff/,
  );
  assert.doesNotMatch(skill, /repeats? that exact prompt/);
  assert.match(
    skill,
    /only when the user's entire message is its uppercase\s+spelling, allowing surrounding whitespace/,
  );
  assert.match(skill, /mixed replies such as\s+`ok CREATE_PLAN`/);
  assert.match(
    skill,
    /Type RECAP to summarize the discussion, CREATE_PLAN to plan the change, or APPLY_FIX to fix it directly\./,
  );
  assert.match(
    skill,
    /Type RECAP to summarize the discussion or CREATE_PLAN to plan the change\./,
  );
  assert.match(
    skill,
    /without creating a saved plan,\s+worktree, or task-owned resources/,
  );
  assert.match(
    skill,
    /Never offer or accept `APPLY_FIX` to bypass authentication,[\s\S]+trust boundary/,
  );
  assert.match(metadata, /RECAP/);
  assert.match(metadata, /APPLY_FIX/);
  assert.match(readme, /^RECAP$/m);
});

test("routine, planned, and controlled work stay proportional", async () => {
  const [agents, skill, readme] = await Promise.all([
    read("AGENTS.md"),
    read(".agents/skills/create-plan/SKILL.md"),
    read("README.md"),
  ]);
  const source = `${agents}\n${skill}\n${readme}`;

  assert.match(
    source,
    /without\s+creating workflow artifacts?|creates no\s+workflow artifact/i,
  );
  assert.match(source, /one living plan/i);
  assert.match(source, /Do not start the Goal automatically/i);
  assert.match(source, /authentication, authorization, payments, secrets/);
  assert.match(source, /independent final review/i);
  assert.match(source, /resolve material decisions/i);
});

test("safety and delivery boundaries remain explicit", async () => {
  const [agents, skill, review] = await Promise.all([
    read("AGENTS.md"),
    read(".agents/skills/create-plan/SKILL.md"),
    read("instructions/shared/plan-review.md"),
  ]);
  const source = `${agents}\n${skill}\n${review}`;

  for (const expectation of [
    /Preserve unrelated work/i,
    /private client, user, firm/i,
    /Required acceptance evidence cannot be (?:deferred|downgraded)/i,
    /Do not commit, push, open a pull request, deploy, release/i,
    /Prevent concurrent agents from editing the same file/i,
    /explicit authority before destructive actions/i,
  ]) {
    assert.match(source, expectation);
  }
});

test("root authority separates planning from saved-plan execution", async () => {
  const [agents, setupDoc] = await Promise.all([
    read("AGENTS.md"),
    read("docs/codex-setup.md"),
  ]);

  assert.match(agents, /\.ai\/\.agents\/skills\/create-plan\/SKILL\.md/);
  assert.match(agents, /native Execute plan, `\/goal`, and ordinary requests/);
  assert.match(agents, /execution does not require invoking `create-plan`/);
  assert.match(agents, /instructions\/shared\/plan-review\.md/);
  assert.match(
    agents,
    /Controlled review must\s+finish before claiming completion/,
  );
  assert.match(setupDoc, /relative link/i);
  assert.match(setupDoc, /`\.ai\/\.agents\/skills\/create-plan\/SKILL\.md`/);
});

test("delivery utilities use repository evidence without workflow metadata", async () => {
  const [organizer, pullRequest, delivery, agents, testing] = await Promise.all(
    [
      read(".agents/skills/git-commit/SKILL.md"),
      read(".agents/skills/pull-request/SKILL.md"),
      read("instructions/shared/delivery-hygiene.md"),
      read("AGENTS.md"),
      read("instructions/shared/testing.md"),
    ],
  );
  const source = `${organizer}\n${pullRequest}\n${delivery}`;

  assert.match(source, /git diff --cached --check/);
  assert.match(source, /complete\s+diff from the merge base/);
  assert.match(source, /explicit validation evidence/);
  assert.match(pullRequest, /Simple change example/);
  assert.match(pullRequest, /Sensitive change example/);
  assert.match(pullRequest, /missing required evidence/);
  assert.match(agents, /Unavailable required evidence blocks completion/);
  for (const reference of [delivery, testing]) {
    assert.match(
      reference,
      /\[Validation and Completion\]\(\.\.\/\.\.\/AGENTS\.md#validation-and-completion\)/,
    );
  }
  for (const skill of [organizer, pullRequest]) {
    assert.match(
      skill,
      /\[Commit Subjects and PR Titles\]\(\.\.\/\.\.\/\.\.\/instructions\/shared\/delivery-hygiene\.md#commit-subjects-and-pr-titles\)/,
    );
  }
  assert.match(delivery, /<type>\(<scope>\): <imperative summary>/);
  assert.match(delivery, /no longer than 72 characters/);
  assert.doesNotMatch(pullRequest, /Do not add commit SHAs, validation, risk/);
  assert.doesNotMatch(source, /Workflow-(Work-Item|Spec|Plan-Revision)/);
});

test("GitHub delivery is shipped and reachable from setup, bootstrap, and publication", async () => {
  const [github, setup, bootstrap, delivery, pullRequest] = await Promise.all([
    read("instructions/shared/github-delivery.md"),
    read(".agents/skills/setup-local-codex/SKILL.md"),
    read("prompts/manage-instructions.md"),
    read("instructions/shared/delivery-hygiene.md"),
    read(".agents/skills/pull-request/SKILL.md"),
  ]);

  assert.match(github, /The local GitHub CLI \(`gh`\) is mandatory/);
  assert.match(github, /`jayelemar`, then `jay-mobii`/);
  assert.match(github, /command-scoped/);
  assert.match(setup, /shared\/github-delivery\.md/);
  assert.match(setup, /existing index/);
  assert.match(bootstrap, /Load `shared\/github-delivery\.md`/);
  assert.match(delivery, /\]\(github-delivery\.md\)/);
  assert.match(
    pullRequest,
    /\]\(\.\.\/\.\.\/\.\.\/instructions\/shared\/github-delivery\.md\)/,
  );
  assert.doesNotMatch(pullRequest, /Do not assume or require GitHub CLI/);
  for (const source of [github, pullRequest]) {
    assert.doesNotMatch(source, /(?:GitHub|explicitly requested) connector/i);
  }
  for (const source of [github, setup, bootstrap, delivery, pullRequest]) {
    assert.doesNotMatch(source, /~\/\.codex-mobii|\/Users\/jetermulo/);
  }
});

test("delivery verifies documented hooks in the actual checkout before commits or pushes", async () => {
  const source = (
    await read("instructions/shared/delivery-hygiene.md")
  ).replace(/\s+/g, " ");
  for (const expectation of [
    /Before a commit or push in a repository with documented hooks/,
    /actual checkout[\s\S]+effective hook path/,
    /expected executable launchers[\s\S]+required helper files[\s\S]+hooks are enabled/,
    /Dependency installation[\s\S]+configured hook path[\s\S]+directly passing quality scripts alone do not prove hook readiness/,
    /commands required by the hook resolve in the environment that launches Git/,
    /git hook run pre-commit` in a disposable checkout with a clean index/,
    /missing or disabled[\s\S]+repository's documented initialization procedure[\s\S]+existing setup authorization/,
    /initialization or verification cannot succeed[\s\S]+report the concrete blocker and stop the commit or push/,
    /Do not bypass hooks or redirect shared Git configuration as a workaround/,
  ]) {
    assert.match(source, expectation);
  }
});

test("plan worktree setup stays native, safe, and independent", async () => {
  const [prepare, selection, checks, copy, toolchain, readme, promptIndex] =
    await Promise.all([
      read(".agents/skills/worktree-setup/SKILL.md"),
      read(".agents/skills/worktree-setup/references/context-selection.md"),
      read(".agents/skills/worktree-setup/references/worktree-checks.md"),
      read(".agents/skills/worktree-setup/references/context-copy.md"),
      read(".agents/skills/worktree-setup/references/toolchain-setup.md"),
      read("README.md"),
      read("prompts/README.md"),
    ]);
  const source = `${prepare}\n${selection}\n${checks}\n${copy}`;
  assert.match(prepare, /\$worktree-setup/);
  assert.match(
    prepare,
    /<workspace>\/\.worktrees\/<plan-name>\/<repository-id>/,
  );
  assert.match(
    prepare,
    /Before selecting context or creating worktrees, read and follow\s+\[context-selection\.md\]/,
  );
  assert.match(
    prepare,
    /Before mutation and\s+again during verification, read and follow\s+\[worktree-checks\.md\]/,
  );
  assert.match(
    prepare,
    /Read and execute the canonical[\s\S]+references\/context-copy\.md/,
  );
  for (const expectation of [
    /worktree add -b '<branch>' '<target>' '<base-commit>'/,
    /Never use `-B`, `--force`/,
    /Preserve unrelated dirty-source changes/,
    /does not\s+authorize secret copying/i,
    /Never stash, clean, reset, switch, merge/,
    /source application changes overlapping the plan/,
    /always copy exact selected source bytes/,
    /no object hard links\s+to the source, no remotes/,
    /Do not stage additions or\s+modify source indexes/,
    /without automatic\s+rollback, source mutation, or cleanup/,
  ])
    assert.match(source, expectation);
  for (const expectation of [
    /canonical_files/,
    /local_files/,
    /workspace_files/,
    /Include source deletions in the inventory/,
    /all managed skills/,
    /no symbolic link in any component/,
    /including tracked canonical candidates and required references/,
    /Preserve an accepted\s+custom override byte-for-byte/,
    /Stop if\s+required context conflicts with an exclusion/,
  ])
    assert.match(selection, expectation);
  assert.doesNotMatch(
    prepare,
    /plan-manifest@|work-status@|worktree-setup@|agent-models\.toml/,
  );
  assert.match(readme, /\$worktree-setup/);
  assert.match(promptIndex, /Worktree Setup/);
  assert.match(
    prepare,
    /Routine setup requires no dependency installation, package manager,\s+network access/,
  );
  assert.match(
    prepare,
    /At the start of execution,\s+require \[toolchain readiness\]\(references\/toolchain-setup\.md\) in each\s+prepared checkout before development begins/,
  );
  assert.match(toolchain, /Check each one in mixed-language projects/);
  assert.match(toolchain, /## Node projects using Corepack/);
  assert.match(toolchain, /## Python projects/);
  const hookReference = toolchain.match(
    /\[hook verification\]\(([^)#]+)#hook-verification\)/,
  );
  assert.ok(
    hookReference,
    "toolchain readiness must link to hook verification",
  );
  const hookGuidance = await read(
    path.join(".agents/skills/worktree-setup/references", hookReference[1]),
  );
  assert.match(hookGuidance, /^## Hook verification$/m);
  assert.match(
    prepare,
    /\[Hook verification\]\(\.\.\/\.\.\/\.\.\/instructions\/shared\/delivery-hygiene\.md#hook-verification\)/,
  );
});

test("successful setup emits only self-contained handoffs and failures cannot launch", async () => {
  const source = await read(".agents/skills/worktree-setup/SKILL.md");
  const output = source.split("## Output\n")[1];
  assert.ok(output, "setup must define its output contract");
  assert.match(
    output,
    /exactly two fenced code blocks: first `text`, then\s+`bash`/,
  );
  assert.match(
    output,
    /No headings, status report, extra success narrative, or automatic\s+execution/,
  );
  const blocks = [...output.matchAll(/```(text|bash)\n([\s\S]*?)\n```/g)];
  assert.deepEqual(
    blocks.map((block) => block[1]),
    ["text", "bash"],
  );
  assert.match(
    blocks[0][2],
    /^\/goal Implement <task-root>\/\.ai\/plans\/<plan-name>\.md\./,
  );
  assert.match(blocks[0][2], /<repository-id>=<absolute-worktree-path>/);
  assert.match(
    blocks[0][2],
    /Before development in each prepared checkout, follow \.ai\/\.agents\/skills\/worktree-setup\/references\/toolchain-setup\.md\./,
  );
  assert.match(
    blocks[0][2],
    /Verify hooks before commits or pushes following \.ai\/instructions\/shared\/delivery-hygiene\.md#hook-verification/,
  );
  assert.match(
    blocks[0][2],
    /Preserve the plan's boundaries[\s\S]+keep it updated[\s\S]+run every required validation[\s\S]+definition of done is proven/,
  );
  assert.doesNotMatch(blocks[0][2], /reported above/);
  assert.match(
    output,
    /For controlled work, require the plan's independent final review before finishing/,
  );
  assert.match(
    blocks[1][2],
    /^tmux new-session -s '<project-title> <plan-name>' -c '<task-root>' -- sh -c '.+' sh rtk proxy codex -C '<task-root>' \\; split-window -d -t '<project-title> <plan-name>:' -h -p 67 -c '<task-root>'$/,
  );
  assert.ok(blocks[1][2].includes('"$@" || exec "${SHELL:-/bin/sh}"'));
  assert.match(output, /one session for multiple repositories/);
  assert.match(
    output,
    /Blocked or partial setup returns only `Error:`[\s\S]+`Fix:`/,
  );
  assert.match(output, /`Created:`[\s\S]+only when partial creation occurred/);
  assert.match(
    output,
    /Emit neither the `\/goal` prompt nor\s+the tmux launch command/,
  );
  assert.doesNotMatch(
    source,
    /Preparation: Ready|Repositories: <id:|Validation: <checks passed/,
  );
});

test("worktree handoffs use Full Access and retain resource preflight", async () => {
  const [setup, resources] = await Promise.all([
    read(".agents/skills/worktree-setup/SKILL.md"),
    read("instructions/shared/task-resources.md"),
  ]);
  const [handoff] = setup.match(/^\/goal .+$/m);
  assert.match(handoff, /Start Codex at <task-root>/);
  assert.match(handoff, /verify effective Full Access/);
  assert.match(handoff, /task-resources\.md#worktree-startup/);
  assert.match(
    handoff,
    /<required-startup-checks>.*Initialize only before the first allocation/,
  );
  assert.match(
    handoff,
    /If a required startup check still fails after the prescribed retry or its approval is denied or unavailable, stop before `init`, provider creation, or the affected tests\. Name the blocked capability and report the recovery from Worktree startup\./,
  );
  assert.match(
    setup,
    /Docker connectivity check\s+when the plan explicitly requires local Docker/,
  );
  assert.match(
    setup,
    /loopback check when the plan explicitly requires local browser testing/,
  );
  assert.match(setup, /Omit both checks when neither is required/);
  assert.match(
    setup,
    /existing parent-backed plan that needs resources, include\s+`check-writes --full-access`/,
  );
  assert.doesNotMatch(setup, /launch-codex|dangerously-bypass-approvals/);
  assert.match(setup, /client's approved Full Access setting/);

  const [, startup] = resources.split("## Worktree startup\n");
  const [worktree, parentBacked] = startup.split(
    "### Existing parent-backed plans\n",
  );
  assert.match(worktree, /rtk proxy codex -C '<task-root>'\n/);
  assert.match(
    worktree,
    /verify the working directory and approval policy\s+with `\/status` and the sandbox with `\/permissions`/,
  );
  assert.match(
    worktree,
    /Worktree setup selects Full Access in the\s+task root's `\.codex\/config\.toml`/,
  );
  assert.match(
    worktree,
    /If managed policy restricts Full Access,\s+ask the administrator to allow the profile for the session at the same task root/,
  );
  assert.match(worktree, /configured approval policy and reviewer still apply/);
  assert.match(worktree, /Full Access applies beyond the worktree/);
  assert.match(worktree, /A nonempty `DOCKER_HOST` takes precedence/);
  assert.match(
    worktree,
    /rtk docker --host '<local-socket-uri>' version --format/,
  );
  assert.match(
    worktree,
    /Compose named volumes[\s\S]+`driver_opts`[\s\S]+Resolve symlinks/,
  );
  assert.match(worktree, /canonical host source\s+already exists/);
  assert.match(worktree, /`bind\.create_host_path: false`/);
  assert.match(worktree, /`volume\.nocopy: true` on every attachment/);
  assert.match(worktree, /listen\(0, "127\.0\.0\.1"\)/);
  assert.match(worktree, /stop before `init` or the affected test/);
  assert.match(worktree, /Name\s+the blocked permission/);
  assert.match(parentBacked, /Start at the prepared task root in Full Access/);
  assert.match(
    parentBacked,
    /check-writes --workspace .* --plan .* --root '<task-root>' --full-access/,
  );
});

test("workflow cleanup inventories, scopes, confirms, and preserves branches", async () => {
  const [cleanup, cleanupSkill, readme, promptIndex] = await Promise.all([
    read(".agents/skills/cleanup-worktree/references/cleanup-procedure.md"),
    read(".agents/skills/cleanup-worktree/SKILL.md"),
    read("README.md"),
    read("prompts/README.md"),
  ]);

  assert.match(
    cleanupSkill,
    /Read and follow the complete \[cleanup procedure\]\(references\/cleanup-procedure\.md\)[\s\S]+before inventory, confirmation, or mutation/,
  );
  assert.match(cleanup, /CLEAN_UP_ALL/);
  const exclusionExample = /CLEAN_UP_EXCEPT plan-1\.md, plan-2\.md/;
  const commaSeparatedExclusions =
    /CLEAN_UP_EXCEPT [a-z0-9-]+\.md, [a-z0-9-]+\.md/;
  assert.match(cleanup, exclusionExample);
  for (const expectation of [
    /Discover and display the validated direct source plan names[\s\S]+before accepting cleanup scope/,
    /After a valid scope command, build one complete read-only deletion inventory\s+for the selected plans/,
    /with repeated\s+exact `--plan` arguments for the selected set/,
    /Retain that exact JSON preview\s+unchanged for the confirmation handoff/,
    /well-identified active excluded plan can stay active/,
    /Report any blocker\s+and stop before asking for confirmation/,
    /Accept only exact uppercase `CLEAN_UP_ALL`, exact uppercase `CANCEL`, or/,
    /separated by commas with optional surrounding whitespace/,
    /Do not accept[\s\S]+`and`[\s\S]+legacy selector forms/,
    /Scope selection alone grants no deletion authority/,
    /include active plans unless excluded/,
    /never\s+normalize an invalid command or fall back to cleaning everything/,
    /An empty selected set stops without a confirmation or mutation/,
    /selected and preserved targets as bullets[\s\S]+retained branches[\s\S]+shared resources preserved/,
    /repeat discovery, scope-command validation[\s\S]+same scope command before mutation/,
    /Size estimates remain visible and may change without expiring confirmation/,
    /Ordinary edits inside an excluded checkout leave confirmation valid/,
    /For a material change, report the safe difference/,
    /Reject\s+ambiguous\/shared ownership/,
    /Type PROCEED_CLEAN_UP to clean up only the selected plans listed above, or CANCEL to stop\./,
    /Accept only exact uppercase `PROCEED_CLEAN_UP` or `CANCEL`/,
    /`CANCEL` stops unchanged/,
    /anything else makes no changes and repeats that exact prompt/,
    /require a new\s+`PROCEED_CLEAN_UP` or `CANCEL`/,
    /missing task root does not block source-record cleanup/,
    /Retain every Git branch/,
    /Never\s+substitute global `cleanup:local`/,
    /withSelectionResourceLocks\(sourceWorkspace, selectedPlans, callback, \{ fileCleanup: true \}\)/,
    /verifyFileCleanupUnlocked\(originalPreview, cleanupResult\)/,
    /Hold the selected locks throughout steps 4–8/,
    /Do not remove any source plan or record until worktree\/task-root removal\s+succeeds for every selected plan/,
    /Never claim completion with a listed target remaining\s+or a required postcondition unverified/,
  ])
    assert.match(cleanup, expectation);
  for (const source of [readme, promptIndex]) {
    assert.match(source, /\$cleanup-worktree/);
    assert.match(source, /CLEAN_UP_ALL/);
    assert.match(source, commaSeparatedExclusions);
  }
});

test("workflow cleanup treats contained symlinks as leaves and rejects linked boundaries", async () => {
  const cleanup = (
    await read(
      ".agents/skills/cleanup-worktree/references/cleanup-procedure.md",
    )
  ).replace(/\s+/g, " ");

  for (const expectation of [
    /Inspect entries with `lstat` or equivalent no-follow metadata/,
    /Reject symlinks\s+at source `\.ai\/`, `plans\/`, source plan files, task roots, native worktree\s+roots, task-root parent, managed root directories, and every existing ancestor\s+of a cleanup target/,
    /Allow symlinks only inside selected task roots and plan-owned record\s+directories/,
    /including dependency links in `node_modules`, directory links,\s+external-target links, and dangling links/,
    /Treat each link as a leaf; never\s+traverse, inspect, or delete its target/,
    /Check containment and exact plan\s+ownership of the link's own path/,
    /Reject standalone symlink record targets/,
    /complete in-memory symlink inventory of relative entry paths and\s+`readlink` destinations/,
    /Summarize symlink counts and locations by task root or record directory/,
    /group dependency links under `node_modules` and show at most five example\s+paths per group/,
    /Contained links will be removed; external targets remain untouched\./,
    /repeat discovery[\s\S]+full selected inspection, including the complete symlink inventory/,
    /symlink paths and destinations\. Compare every link, including omitted examples/,
    /For a material change,[\s\S]+require a new `PROCEED_CLEAN_UP` or `CANCEL`/,
    /All removal methods, including recursive removal, must never follow\s+directory symlinks/,
    /unlink symlink entries themselves without trailing slashes or\s+target resolution/,
    /was present in the original preview, is listed in `cleanupResult\.removed`, and was verified absent by the file-phase helper/,
    /\.ai\/artifacts\/<plan-name>\/android-<entry-id>\/avd/,
    /verify that exact directory is absent with `lstat`/,
    /Subtract only that directory and its descendants from the confirmed filesystem and symlink inventories/,
    /Keep the ownership proof and other siblings in the expected inventory/,
    /Compare the entire fresh inventory to that expected result/,
  ])
    assert.match(cleanup, expectation);
  assert.doesNotMatch(
    cleanup,
    /Check every target, existing ancestor, and directory descendant for symlinks/,
  );
});

test("session cleanup asks once per eligible preview and requires fresh approval for changes", async () => {
  const [procedure, skill] = await Promise.all([
    read(".agents/skills/cleanup-sessions/references/cleanup-procedure.md"),
    read(".agents/skills/cleanup-sessions/SKILL.md"),
  ]);

  assert.match(skill, /Read and follow the complete \[cleanup procedure\]/);
  for (const expectation of [
    /only local Codex session transcript files older than the\s+user-selected number of days/,
    /every discovered profile/,
    /does not\s+remove indexes, databases, configuration, credentials, caches, logs, plugins,\s+skills, recent transcripts/,
    /Never print transcript paths, thread\/session identifiers, content/,
    /accepts no profile or home-directory override/,
    /excludes any open\s+transcript proven by local process evidence/,
    /Wait for a valid answer\s+before\s+running the helper\. There is no default\./,
    /Show the summary and confirmation prompt together once per eligible preview/,
    /Accept only the exact rendered deletion command or exact uppercase\s+`CANCEL`/,
    /wait for a new exact reply to that summary/,
    /without repeating the summary or prompt/,
    /only if the refreshed inventory is `ready`,\s+contains eligible files, and its preview differs from the approved preview\s+passed to `cleanup-confirmed`/,
    /descriptor-anchored\s+file removal/,
    /A `partial` result means some transcript files were permanently deleted/,
    /deletion was permanent and incomplete/,
    /never removes a profile or the\s+`sessions\/` root/,
  ])
    assert.match(procedure, expectation);
  assert.equal(
    [
      ...procedure.matchAll(
        /Type DELETE_CODEX_SESSIONS_OLDER_THAN_<days>_DAYS to permanently delete the listed old sessions, or CANCEL to stop\./g,
      ),
    ].length,
    1,
  );
  assert.doesNotMatch(
    procedure,
    /CLEAN_CODEX_SESSIONS_OLDER_THAN|PROCEED_CLEAN_CODEX_SESSIONS|--scope/,
  );
});

test("role guidance has one canonical owner with supported runtime settings", async () => {
  const [agents, setup] = await Promise.all([
    read("AGENTS.md"),
    read("docs/codex-setup.md"),
  ]);
  assert.match(
    agents,
    /Before delegating[\s\S]*?\[Subagent Roles and Dispatch\]\(docs\/codex-setup\.md#subagent-roles-and-dispatch\)/,
  );
  assert.doesNotMatch(agents, /fork_turns|<role>_<model_family>/);
  const dispatch = setup
    .split("\n## Subagent Roles and Dispatch\n")[1]
    ?.split("\n## ")[0];
  assert.ok(dispatch, "The setup guide contains the linked dispatch section");
  assert.match(dispatch, /\| `scout`\s+\| `gpt-6-luna`\s+\| `high`\s+\|/);
  assert.match(dispatch, /\| `builder`\s+\| `gpt-6\.2-sol`\s+\| `medium`\s+\|/);
  assert.match(dispatch, /\| `reviewer`\s+\| `gpt-6\.2-sol`\s+\| `xhigh`\s+\|/);
  assert.match(
    dispatch,
    /Select `high` for the builder[\s\S]*?unclear\s+root cause or resolving conflicting behavior across components/,
  );
  assert.match(
    dispatch,
    /If a Medium\s+builder uncovers a deeper issue that needs High, start a fresh builder with\s+the relevant findings/,
  );
  assert.match(dispatch, /builder_sol_medium_form_fix/);
  assert.match(dispatch, /builder_sol_high_sync_investigation/);
  assert.match(dispatch, /fork_turns: "none"/);
  assert.doesNotMatch(dispatch, /fork_turns[^\n]*"4"/);
  assert.match(dispatch, /schema before/);
  assert.match(dispatch, /repository, relevant instruction\s+paths/);
  assert.match(dispatch, /bounded assignment, expected\s+result/);
  assert.match(dispatch, /unavailable/);
  assert.match(dispatch, /Do not silently substitute/);
});

test("canonical skills declare matching metadata and enable normal matching", async () => {
  for (const name of [
    "create-plan",
    "worktree-setup",
    "git-commit",
    "pull-request",
    "show-summary",
    "cleanup-worktree",
    "cleanup-sessions",
    "setup-local-codex",
    "manual-qa-checklist",
    "brainstorm",
    "teacher",
    "record-demo",
  ]) {
    const skill = await read(`.agents/skills/${name}/SKILL.md`);
    const metadata = await read(`.agents/skills/${name}/agents/openai.yaml`);
    assert.ok(skill.startsWith(`---\nname: ${name}\n`));
    assert.ok(metadata.includes(`$${name}`));
    assert.doesNotMatch(metadata, /allow_implicit_invocation:\s*false/);
  }
});

test("teacher skill reviews manual and explicitly delegated steps", async () => {
  const [skill, metadata] = await Promise.all([
    read(".agents/skills/teacher/SKILL.md"),
    read(".agents/skills/teacher/agents/openai.yaml"),
  ]);

  assert.match(skill, /^---\nname: teacher\ndescription: .+\n---/);
  assert.match(skill, /explicitly invokes \$teacher/);
  assert.match(skill, /exact\s+uppercase `START`/);
  assert.match(skill, /standalone `APPLY_STEP`/);
  assert.match(skill, /standalone `DONE`[^\n]*read-only/);
  assert.match(skill, /preserve compatible learner edits/i);
  assert.match(skill, /fresh `APPLY_STEP`/);
  assert.match(skill, /For either command, review/);
  assert.match(
    skill,
    /focused test file and directly required test\s+fixtures/,
  );
  assert.match(skill, /Automatically run the smallest relevant test command/);
  assert.doesNotMatch(skill + metadata, /MISSING:|CHANGE:/);
  assert.match(metadata, /\$teacher/);
  assert.match(metadata, /\bDONE\b/);
  assert.match(metadata, /\bAPPLY_STEP\b/);
});
