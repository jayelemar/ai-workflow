#!/usr/bin/env node

import { spawn } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  lstat,
  readdir,
  readFile,
  readlink,
  realpath,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { parsers as markdownParsers } from "prettier/plugins/markdown";

export const workflowRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const BOOTSTRAP_SOURCE_PATHS = [
  ".codex/config.toml",
  ".gitignore",
  ".husky/pre-commit",
  ".husky/pre-push",
  ".node-version",
  "AGENTS.md",
  "README.md",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
];

const CANONICAL_INSTRUCTION_ROOTS = [
  "instructions/shared",
  "instructions/mobile",
  "instructions/desktop",
  "instructions/web",
  "instructions/server",
];

const CANONICAL_SOURCE_ROOTS = [
  ".agents/skills",
  ".github",
  "docs",
  ...CANONICAL_INSTRUCTION_ROOTS,
  "prompts",
  "scripts",
];

const LOCAL_ONLY_ROOTS = [
  "artifacts",
  "logs",
  "plans",
  "specs",
  "state",
  "tmp",
];

const LOCAL_IGNORE_PROBES = [
  "instructions/.health-check-probe.md",
  "instructions/local/.health-check-probe.md",
  "instructions/local/nested/.health-check-probe.md",
  "plans/.health-check-probe",
  "specs/.health-check-probe",
  "artifacts/.health-check-probe",
  "logs/.health-check-probe",
  "state/.health-check-probe",
  "tmp/.health-check-probe",
];

const FORMAT_ROOTS = [
  ".agents",
  ".github",
  "AGENTS.md",
  "README.md",
  "docs",
  "instructions",
  "prompts",
  "scripts",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
];

const REFERENCE_ROOTS = [
  ".agents",
  "AGENTS.md",
  "README.md",
  "docs",
  "instructions",
  "prompts",
];

const pathExists = async (targetPath) => {
  try {
    await access(targetPath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
};

const pathIsDirectory = async (targetPath) => {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
};

const pathIsFile = async (targetPath) => {
  try {
    return (await stat(targetPath)).isFile();
  } catch {
    return false;
  }
};

const isContainedFile = async (directory, target) => {
  try {
    const base = await realpath(directory);
    const resolved = await realpath(target);
    const relative = path.relative(base, resolved);
    return (
      relative !== "" &&
      !relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative) &&
      (await pathIsFile(resolved))
    );
  } catch {
    return false;
  }
};

const validateConfiguration = async ({ root, stderr }) => {
  const target = path.join(root, ".codex/config.toml");
  if (!(await isContainedFile(root, target))) {
    stderr("FAIL unsafe or missing .codex/config.toml");
    return false;
  }
  let config;
  try {
    config = parseToml(await readFile(target, "utf8"));
  } catch {
    // Parser errors can contain source excerpts and credential-bearing values.
    stderr("FAIL .codex/config.toml is unreadable or malformed TOML");
    return false;
  }
  const string = (value) =>
    typeof value === "string" && value.trim().length > 0;
  const agents = config.agents;
  if (
    !string(config.model) ||
    !agents ||
    Array.isArray(agents) ||
    typeof agents !== "object" ||
    !string(agents.default_subagent_model) ||
    !string(agents.default_subagent_reasoning_effort)
  ) {
    stderr(
      "FAIL .codex/config.toml requires model and an agents table with nonempty default_subagent_model and default_subagent_reasoning_effort strings",
    );
    return false;
  }
  return true;
};

const collectFiles = async (root, targetPath, predicate) => {
  const absolutePath = path.join(root, targetPath);
  if (!(await pathExists(absolutePath))) return [];
  if (!(await pathIsDirectory(absolutePath))) {
    return predicate(targetPath) ? [targetPath] : [];
  }

  const collected = [];
  for (const entry of await readdir(absolutePath, { withFileTypes: true })) {
    if ([".git", "node_modules"].includes(entry.name)) {
      continue;
    }
    const relativePath = path.posix.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      collected.push(...(await collectFiles(root, relativePath, predicate)));
    } else if (predicate(relativePath)) {
      collected.push(relativePath);
    }
  }
  return collected;
};

const collectFromRoots = async (root, roots, predicate) => {
  const files = await Promise.all(
    roots.map((sourceRoot) => collectFiles(root, sourceRoot, predicate)),
  );
  return [...new Set(files.flat())].sort();
};

const runCommand = (command) =>
  new Promise((resolve) => {
    const child = spawn(command.command, command.args, {
      cwd: command.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) =>
      resolve({ exitCode: 127, stdout, stderr: error.message }),
    );
    child.on("close", (exitCode) =>
      resolve({ exitCode: exitCode ?? 1, stdout, stderr }),
    );
  });

export const parseHealthCheckArgs = (args) => {
  if (args.length === 0) return { full: false };
  if (args.length === 1 && args[0] === "--full") return { full: true };
  if (args.length === 1 && ["-h", "--help"].includes(args[0])) {
    return { help: true, full: false };
  }
  return { error: `Unknown option: ${args.join(" ")}`, full: false };
};

const runStep = async ({ label, command, commandExecutor, root, stderr }) => {
  const result = await commandExecutor({ ...command, cwd: root });
  if (result.exitCode === 0) return { ok: true, result };
  stderr(`FAIL ${label}`);
  if (result.stdout?.trim()) stderr(result.stdout.trim());
  if (result.stderr?.trim()) stderr(result.stderr.trim());
  return { ok: false, result };
};

const gitCheck = async ({
  label,
  args,
  expectExitCode,
  commandExecutor,
  root,
  stderr,
}) => {
  const result = await commandExecutor({
    command: "git",
    args,
    cwd: root,
  });
  if (result.exitCode === expectExitCode) return true;
  stderr(`FAIL ${label}`);
  if (result.stdout?.trim()) stderr(result.stdout.trim());
  if (result.stderr?.trim()) stderr(result.stderr.trim());
  return false;
};

const listTrackedPaths = async ({ commandExecutor, cwd, pathspecs }) => {
  const result = await commandExecutor({
    command: "git",
    args: ["ls-files", "-z", "--", ...pathspecs],
    cwd,
  });
  return {
    ...result,
    paths: result.stdout.split("\0").filter(Boolean).sort(),
  };
};

const validateNestedRepository = async ({ commandExecutor, root, stderr }) => {
  const nestedGit = await commandExecutor({
    command: "git",
    args: ["rev-parse", "--show-toplevel"],
    cwd: root,
  });
  if (nestedGit.exitCode !== 0) {
    stderr("FAIL inspect nested Git repository");
    if (nestedGit.stdout?.trim()) stderr(nestedGit.stdout.trim());
    if (nestedGit.stderr?.trim()) stderr(nestedGit.stderr.trim());
    return false;
  }

  const detectedRoot = nestedGit.stdout.trim();
  if (!detectedRoot) {
    stderr("FAIL inspect nested Git repository: empty top-level path");
    return false;
  }
  if (path.resolve(detectedRoot) !== root) {
    stderr(
      `FAIL inspect nested Git repository: unexpected top-level path ${detectedRoot}`,
    );
    return false;
  }

  return true;
};

const validateCanonicalSource = async ({ commandExecutor, root, stderr }) => {
  const discovered = [
    ...BOOTSTRAP_SOURCE_PATHS,
    ...(await collectFromRoots(root, CANONICAL_SOURCE_ROOTS, () => true)),
  ].sort();

  for (const relativePath of discovered) {
    if (!(await pathIsFile(path.join(root, relativePath)))) {
      stderr(`FAIL required source is missing or not a file: ${relativePath}`);
      return false;
    }
  }

  for (const relativePath of discovered) {
    if (
      !(await gitCheck({
        label: `canonical source is allowlisted: ${relativePath}`,
        args: ["check-ignore", "--no-index", "-q", "--", relativePath],
        expectExitCode: 1,
        commandExecutor,
        root,
        stderr,
      }))
    ) {
      return false;
    }
  }

  const tracked = await listTrackedPaths({
    commandExecutor,
    cwd: root,
    pathspecs: [...BOOTSTRAP_SOURCE_PATHS, ...CANONICAL_SOURCE_ROOTS],
  });
  if (tracked.exitCode !== 0) {
    stderr("FAIL list nested tracked source");
    if (tracked.stderr?.trim()) stderr(tracked.stderr.trim());
    return false;
  }

  const trackedPaths = new Set(tracked.paths);
  const untracked = discovered.filter(
    (relativePath) => !trackedPaths.has(relativePath),
  );
  if (untracked.length > 0) {
    stderr(`FAIL canonical source is untracked:\n${untracked.join("\n")}`);
    return false;
  }

  const missing = [];
  for (const relativePath of tracked.paths) {
    if (!(await pathIsFile(path.join(root, relativePath)))) {
      missing.push(relativePath);
    }
  }
  if (missing.length > 0) {
    stderr(
      `FAIL tracked source is missing or not a file:\n${missing.join("\n")}`,
    );
    return false;
  }

  return true;
};

const isLocalInstructionPath = (relativePath) =>
  relativePath.startsWith("instructions/") &&
  !CANONICAL_INSTRUCTION_ROOTS.some((root) =>
    relativePath.startsWith(`${root}/`),
  );

const validateLocalPaths = async ({
  commandExecutor,
  instructionRoutes,
  root,
  stderr,
}) => {
  const localFiles = await collectFromRoots(root, LOCAL_ONLY_ROOTS, () => true);
  const localInstructionFiles = await collectFiles(
    root,
    "instructions",
    isLocalInstructionPath,
  );
  const routedLocalInstructions = instructionRoutes
    .map((route) => path.posix.join("instructions", route))
    .filter(isLocalInstructionPath);
  const ignorePaths = [
    ...new Set([
      ...LOCAL_IGNORE_PROBES,
      ...localFiles,
      ...localInstructionFiles,
      ...routedLocalInstructions,
    ]),
  ].sort();

  for (const relativePath of ignorePaths) {
    if (
      !(await gitCheck({
        label: `local path remains ignored: ${relativePath}`,
        args: ["check-ignore", "--no-index", "-q", "--", relativePath],
        expectExitCode: 0,
        commandExecutor,
        root,
        stderr,
      }))
    ) {
      return false;
    }
  }

  const tracked = await listTrackedPaths({
    commandExecutor,
    cwd: root,
    pathspecs: ["instructions", ...LOCAL_ONLY_ROOTS],
  });
  if (tracked.exitCode !== 0) {
    stderr("FAIL list tracked local workflow paths");
    if (tracked.stderr?.trim()) stderr(tracked.stderr.trim());
    return false;
  }
  const trackedLocalPaths = tracked.paths.filter(
    (relativePath) =>
      isLocalInstructionPath(relativePath) ||
      LOCAL_ONLY_ROOTS.some(
        (localRoot) =>
          relativePath === localRoot ||
          relativePath.startsWith(`${localRoot}/`),
      ),
  );
  if (trackedLocalPaths.length > 0) {
    stderr(`FAIL local path is tracked:\n${trackedLocalPaths.join("\n")}`);
    return false;
  }
  return true;
};

const validateLiteralReferences = async ({ root, stderr }) => {
  const markdownFiles = await collectFromRoots(root, REFERENCE_ROOTS, (file) =>
    file.endsWith(".md"),
  );
  const missing = new Set();

  for (const markdownFile of markdownFiles) {
    const source = await readFile(path.join(root, markdownFile), "utf8");
    for (const match of source.matchAll(/\.ai\/[A-Za-z0-9_./*<>@-]+/g)) {
      const reference = match[0].replace(/[.,;:]+$/, "");
      if (/[<>*]/.test(reference)) continue;
      if (
        /^\.ai\/(artifacts|logs|plans|specs|state|tmp)(\/|$)/.test(reference)
      ) {
        continue;
      }
      const target = path.resolve(root, "..", reference);
      if (!(await pathExists(target))) {
        missing.add(`${markdownFile}: ${reference}`);
      }
    }
  }

  if (missing.size === 0) return true;
  stderr(
    `FAIL missing literal .ai references:\n${[...missing].sort().join("\n")}`,
  );
  return false;
};

function* markdownNodes(node, skipFootnotes = false) {
  if (skipFootnotes && node.type === "footnoteDefinition") return;
  yield node;
  for (const child of node.children ?? [])
    yield* markdownNodes(child, skipFootnotes);
}

const markdownHeadingText = (node) => {
  if (node.children) return node.children.map(markdownHeadingText).join("");
  if (["text", "inlineCode"].includes(node.type)) return node.value;
  return ["image", "imageReference"].includes(node.type)
    ? (node.alt ?? "")
    : "";
};

const markdownReferences = async (source) => {
  const tree = await markdownParsers.markdown.parse(
    source.replace(/^\uFEFF/, ""),
    {},
  );
  const definitions = new Map();
  const footnotes = new Map();
  // Reference definitions are global, even inside unrendered footnotes.
  for (const node of markdownNodes(tree)) {
    if (["definition", "footnoteDefinition"].includes(node.type)) {
      const entries = node.type === "definition" ? definitions : footnotes;
      const identifier = node.identifier.toUpperCase();
      if (!entries.has(identifier)) entries.set(identifier, node);
    }
  }
  const nodes = [...markdownNodes(tree, true)];
  const seenFootnotes = new Set();
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index];
    if (node.type !== "footnoteReference") continue;
    const identifier = node.identifier.toUpperCase();
    const definition = footnotes.get(identifier);
    if (!definition || seenFootnotes.has(identifier)) continue;
    seenFootnotes.add(identifier);
    for (const child of definition.children) {
      for (const descendant of markdownNodes(child, true))
        nodes.push(descendant);
    }
  }
  const headings = new Set();
  for (const node of nodes) {
    if (node.type === "heading") {
      const base = markdownHeadingText(node)
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "")
        .replace(/ /g, "-");
      let heading = base;
      let suffix = 0;
      while (headings.has(heading)) heading = `${base}-${++suffix}`;
      headings.add(heading);
    }
  }
  const links = [];
  for (const node of nodes) {
    const destination = ["link", "image"].includes(node.type)
      ? node
      : ["linkReference", "imageReference"].includes(node.type)
        ? definitions.get(node.identifier.toUpperCase())
        : undefined;
    if (destination) {
      links.push({
        url: destination.url,
        line: node.position.start.line,
      });
    }
  }
  return { headings, links };
};

const resolveMissingTarget = async (target) => {
  const root = path.parse(target).root;
  let resolved = root;
  let pending = target.slice(root.length).split(path.sep);
  let symlinks = 0;
  while (pending.length) {
    const component = pending.shift();
    if (!component || component === ".") continue;
    if (component === "..") {
      resolved = path.dirname(resolved);
      continue;
    }
    const candidate = path.join(resolved, component);
    let entry;
    try {
      entry = await lstat(candidate);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code)) return undefined;
    }
    if (!entry?.isSymbolicLink()) {
      resolved = candidate;
      continue;
    }
    // Bound traversal so a cyclic link cannot stall health.
    if (++symlinks > 40) return undefined;
    let destination;
    try {
      destination = await readlink(candidate);
    } catch {
      return undefined;
    }
    const destinationRoot = path.parse(destination).root;
    if (destinationRoot) resolved = destinationRoot;
    pending = [
      ...destination.slice(destinationRoot.length).split(path.sep),
      ...pending,
    ];
  }
  return resolved;
};

const validateMarkdownReferences = async ({ root, stderr }) => {
  const files = await collectFromRoots(root, REFERENCE_ROOTS, (file) =>
    file.endsWith(".md"),
  );
  const realRoot = await realpath(root);
  const contained = (base, target) => {
    const relative = path.relative(base, target);
    return (
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };
  const documents = new Map();
  const document = async (file) => {
    if (!documents.has(file)) {
      documents.set(
        file,
        await markdownReferences(await readFile(file, "utf8")),
      );
    }
    return documents.get(file);
  };
  const failures = new Set();
  for (const file of files) {
    const absolute = path.join(root, file);
    if (!(await isContainedFile(root, absolute))) continue;
    let parsed;
    try {
      parsed = await document(absolute);
    } catch {
      failures.add(`${file}:1: unreadable or invalid Markdown`);
      continue;
    }
    for (const { url, line } of parsed.links) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url)) continue;
      const hash = url.indexOf("#");
      const rawPath = (hash < 0 ? url : url.slice(0, hash)).split("?")[0];
      const rawFragment = hash < 0 ? "" : url.slice(hash + 1);
      let pathname;
      try {
        pathname = decodeURIComponent(rawPath);
      } catch {
        failures.add(`${file}:${line}: invalid local reference encoding`);
        continue;
      }
      const target = pathname
        ? pathname.startsWith("/")
          ? path.resolve(root, `.${pathname}`)
          : path.resolve(path.dirname(absolute), pathname)
        : absolute;
      if (!contained(root, target)) continue;
      const relative = path.relative(root, target);
      if (
        LOCAL_ONLY_ROOTS.some(
          (local) =>
            relative === local || relative.startsWith(`${local}${path.sep}`),
        )
      )
        continue;
      let realTarget;
      let targetStat;
      try {
        realTarget = await realpath(target);
        if (!contained(realRoot, realTarget)) continue;
        targetStat = await stat(realTarget);
      } catch {
        if (!realTarget) {
          const resolvedTarget = await resolveMissingTarget(target);
          if (resolvedTarget && !contained(realRoot, resolvedTarget)) continue;
        }
        failures.add(
          `${file}:${line}: missing local target ${JSON.stringify(relative)}`,
        );
        continue;
      }
      if (!targetStat.isFile() && !targetStat.isDirectory()) {
        failures.add(
          `${file}:${line}: invalid local target ${JSON.stringify(relative)}`,
        );
      } else if (rawFragment && targetStat.isFile() && /\.md$/i.test(target)) {
        let fragment;
        try {
          fragment = decodeURIComponent(rawFragment);
        } catch {
          failures.add(`${file}:${line}: invalid local reference encoding`);
          continue;
        }
        try {
          if (!(await document(realTarget)).headings.has(fragment)) {
            failures.add(
              `${file}:${line}: missing heading ${JSON.stringify(`${relative}#${fragment}`)}`,
            );
          }
        } catch {
          failures.add(
            `${file}:${line}: unreadable or invalid Markdown target ${JSON.stringify(relative)}`,
          );
        }
      }
    }
  }
  if (!failures.size) return true;
  stderr(
    `FAIL invalid local Markdown references:\n${[...failures].sort().join("\n")}`,
  );
  return false;
};

const readInstructionRoutes = async ({ root, stderr }) => {
  const indexPath = path.join(root, "instructions/index.md");
  if (
    !(await isContainedFile(root, indexPath)) ||
    !(await isContainedFile(path.join(root, "instructions"), indexPath))
  ) {
    stderr("FAIL missing local instruction index: instructions/index.md");
    return null;
  }

  const indexSource = await readFile(indexPath, "utf8");
  const rulesHeading = /^## Rules\s*$/m.exec(indexSource);
  if (!rulesHeading) {
    stderr("FAIL instruction index is missing its Rules section");
    return null;
  }
  const afterHeading = indexSource.slice(
    rulesHeading.index + rulesHeading[0].length,
  );
  const nextSection = afterHeading.search(/^## /m);
  const rulesSource =
    nextSection < 0 ? afterHeading : afterHeading.slice(0, nextSection);
  const loadBullets = [];
  let currentBullet;
  for (const line of rulesSource.split("\n")) {
    if (line.startsWith("- ")) {
      if (currentBullet?.includes("Load ")) loadBullets.push(currentBullet);
      currentBullet = line;
    } else if (currentBullet !== undefined) {
      currentBullet += `\n${line}`;
    }
  }
  if (currentBullet?.includes("Load ")) loadBullets.push(currentBullet);

  const routes = new Set();
  for (const bullet of loadBullets) {
    for (const match of bullet.matchAll(/`([^`\r\n]+\.md)`/g)) {
      const route = match[1];
      if (
        !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.md$/.test(route) ||
        route.split("/").some((part) => part === "." || part === "..")
      ) {
        stderr("FAIL unsafe instruction route in local index");
        return null;
      }
      routes.add(match[1]);
    }
  }
  return [...routes].sort();
};

const validateInstructionRoutes = async ({
  instructionRoutes,
  root,
  stderr,
}) => {
  const missing = new Set();
  for (const route of instructionRoutes) {
    const target = path.join(root, "instructions", route);
    if (
      !(await isContainedFile(path.join(root, "instructions"), target)) ||
      !(await isContainedFile(root, target))
    ) {
      missing.add(route);
    }
  }

  if (missing.size === 0) return true;
  stderr(
    `FAIL missing relative instruction routes:\n${[...missing].sort().join("\n")}`,
  );
  return false;
};

const validateParentIndex = async ({
  commandExecutor,
  root,
  stdout,
  stderr,
}) => {
  const parentRoot = path.dirname(root);
  const parentGitEntry = path.join(parentRoot, ".git");
  try {
    await lstat(parentGitEntry);
  } catch (error) {
    if (error?.code === "ENOENT") {
      stdout("SKIP parent .ai index isolation: not applicable");
      return true;
    }
    stderr("FAIL inspect parent Git repository entry");
    stderr(error instanceof Error ? error.message : String(error));
    return false;
  }

  const parentGit = await commandExecutor({
    command: "git",
    args: ["rev-parse", "--show-toplevel"],
    cwd: parentRoot,
  });
  if (parentGit.exitCode !== 0) {
    stderr("FAIL inspect parent Git repository");
    if (parentGit.stdout?.trim()) stderr(parentGit.stdout.trim());
    if (parentGit.stderr?.trim()) stderr(parentGit.stderr.trim());
    return false;
  }

  const detectedRoot = parentGit.stdout.trim();
  if (!detectedRoot) {
    stderr("FAIL inspect parent Git repository: empty top-level path");
    return false;
  }
  if (path.resolve(detectedRoot) !== parentRoot) {
    stderr(
      `FAIL inspect parent Git repository: unexpected top-level path ${detectedRoot}`,
    );
    return false;
  }

  const tracked = await listTrackedPaths({
    commandExecutor,
    cwd: parentRoot,
    pathspecs: [".ai"],
  });
  if (tracked.exitCode !== 0) {
    stderr("FAIL list parent tracked .ai paths");
    if (tracked.stderr?.trim()) stderr(tracked.stderr.trim());
    return false;
  }
  if (tracked.paths.length === 0) return true;

  stderr(`FAIL parent tracks .ai paths:\n${tracked.paths.join("\n")}`);
  return false;
};

export const runHealthCheck = async ({
  args = process.argv.slice(2),
  commandExecutor = runCommand,
  stdout = console.log,
  stderr = console.error,
  workflowDirectory = workflowRoot,
} = {}) => {
  const root = path.resolve(workflowDirectory);
  const options = parseHealthCheckArgs(args);
  if (options.help) {
    stdout("Usage: node scripts/maintenance/health-check.mjs [--full]");
    return { ok: true, root };
  }
  if (options.error) {
    stderr(`FAIL parse arguments: ${options.error}`);
    return { ok: false, root };
  }

  if (!(await validateNestedRepository({ commandExecutor, root, stderr }))) {
    return { ok: false, root };
  }

  if (!(await validateCanonicalSource({ commandExecutor, root, stderr }))) {
    return { ok: false, root };
  }
  if (!(await validateConfiguration({ root, stderr }))) {
    return { ok: false, root };
  }

  const instructionRoutes = await readInstructionRoutes({ root, stderr });
  if (!instructionRoutes) return { ok: false, root };

  if (
    !(await validateLocalPaths({
      commandExecutor,
      instructionRoutes,
      root,
      stderr,
    }))
  ) {
    return { ok: false, root };
  }
  if (!(await validateInstructionRoutes({ instructionRoutes, root, stderr }))) {
    return { ok: false, root };
  }
  if (!(await validateLiteralReferences({ root, stderr }))) {
    return { ok: false, root };
  }
  if (!(await validateMarkdownReferences({ root, stderr }))) {
    return { ok: false, root };
  }
  if (!(await validateParentIndex({ commandExecutor, root, stdout, stderr }))) {
    return { ok: false, root };
  }

  const formatFiles = await collectFromRoots(root, FORMAT_ROOTS, (file) =>
    /\.(md|mjs|ts|json|yaml)$/.test(file),
  );
  const formatStep = await runStep({
    label: "workflow Markdown and script formatting",
    command: {
      command: "pnpm",
      args: ["exec", "prettier", "--check", ...formatFiles],
    },
    commandExecutor,
    root,
    stderr,
  });
  if (!formatStep.ok) return { ok: false, root };

  if (options.full) {
    const testFiles = await collectFiles(root, "scripts", (file) =>
      /\.test\.(mjs|ts)$/.test(file),
    );
    const testStep = await runStep({
      label: "workflow script tests",
      command: {
        command: process.execPath,
        args: ["--import", "tsx", "--test", ...testFiles.sort()],
      },
      commandExecutor,
      root,
      stderr,
    });
    if (!testStep.ok) return { ok: false, root };
  }

  stdout("PASS .ai health check");
  return { ok: true, root };
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await runHealthCheck();
  process.exitCode = result.ok ? 0 : 1;
}
