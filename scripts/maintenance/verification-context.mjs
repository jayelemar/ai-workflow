import { constants } from "node:fs";
import {
  access,
  lstat,
  readFile,
  readdir,
  realpath,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { parsers as markdownParsers } from "prettier/plugins/markdown";

export const CANONICAL_INSTRUCTION_ROOTS = [
  "instructions/shared",
  "instructions/mobile",
  "instructions/desktop",
  "instructions/web",
  "instructions/server",
];

export const LOCAL_ONLY_ROOTS = [
  "artifacts",
  "logs",
  "plans",
  "specs",
  "state",
  "tmp",
];

export const REFERENCE_ROOTS = [
  ".agents",
  "AGENTS.md",
  "README.md",
  "docs",
  "instructions",
  "prompts",
];

export const isReferenceDocument = (file) =>
  file.endsWith(".md") &&
  REFERENCE_ROOTS.some((root) => file === root || file.startsWith(`${root}/`));

export const pathExists = async (targetPath) => {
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

export const pathIsFile = async (targetPath) => {
  try {
    return (await stat(targetPath)).isFile();
  } catch {
    return false;
  }
};

export const isContainedFile = async (directory, target) => {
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

export const collectFiles = async (root, targetPath, predicate) => {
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

export const collectFromRoots = async (root, roots, predicate) => {
  const files = await Promise.all(
    roots.map((sourceRoot) => collectFiles(root, sourceRoot, predicate)),
  );
  return [...new Set(files.flat())].sort();
};

export const listTrackedPaths = async ({ commandExecutor, cwd, pathspecs }) => {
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

export const isLocalInstructionPath = (relativePath) =>
  relativePath.startsWith("instructions/") &&
  !CANONICAL_INSTRUCTION_ROOTS.some(
    (root) => relativePath === root || relativePath.startsWith(`${root}/`),
  );

export const literalReferences = (source) =>
  [...source.matchAll(/\.ai\/[A-Za-z0-9_./*<>@-]+/g)]
    .map(([value]) => value.replace(/[.,;:]+$/, ""))
    .filter((reference) => !/[<>*]/.test(reference));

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

export const markdownReferences = async (source) => {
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

export const readInstructionRoutes = async ({ root, stderr }) => {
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

const assertInstructionPath = async (
  root,
  relative,
  source,
  allowDirectory = false,
) => {
  const parts = relative.split("/");
  if (
    parts.some((part) =>
      /^(?:\.git|node_modules|\.cache|dist|build|out|logs?|artifacts|state|tmp|credentials(?:\..*)?|\.env.*|\.ssh|\.netrc|\.npmrc|\.pnpmfile\..*|\.corepack\.env|\.gitconfig|package\.json|\.prettierignore|\.prettierrc(?:\..*)?|prettier\.config\..*|\.editorconfig)$|\.(?:pem|key|p12|pfx)$/i.test(
        part,
      ),
    )
  ) {
    throw new Error("Excluded path referenced by local instructions");
  }
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const entry = await lstat(current).catch((error) => {
      if (!source && error.code === "ENOENT") return null;
      throw error;
    });
    if (!entry) return;
    const leaf = index === parts.length - 1;
    const accepted = leaf
      ? (source && entry.isFile()) || (allowDirectory && entry.isDirectory())
      : entry.isDirectory();
    if (!accepted) {
      throw new Error(
        `Unsafe or conflicting instruction path: ${JSON.stringify(relative)}`,
      );
    }
    if (leaf) {
      if (source) await access(current, constants.R_OK);
      return entry.isDirectory();
    }
  }
};

async function assertOriginalInstructionPath(root, target) {
  const parts = target.split("/");
  if (!parts.includes("..")) return;
  let current = root;
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (current === root) {
        throw new Error(
          `Unsafe or conflicting instruction path: ${JSON.stringify(target)}`,
        );
      }
      current = path.dirname(current);
      continue;
    }
    current = path.join(current, part);
    const entry = await lstat(current).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (entry?.isSymbolicLink()) {
      throw new Error(
        `Unsafe or conflicting instruction path: ${JSON.stringify(target)}`,
      );
    }
  }
}

async function addLocalInstructionReferences(
  files,
  trackedPaths,
  roots,
  relative,
  source,
) {
  const add = async (target) => {
    const normalized = path.posix.normalize(target).replace(/\/$/, "");
    const top = normalized.split("/", 1)[0];
    if (
      !normalized ||
      [".", "..", ".git", "node_modules"].includes(top) ||
      path.posix.isAbsolute(normalized) ||
      LOCAL_ONLY_ROOTS.includes(top) ||
      trackedPaths.has(normalized)
    )
      return;
    for (const root of roots) await assertOriginalInstructionPath(root, target);
    files.add(normalized);
  };
  for (const literal of literalReferences(source)) {
    await add(literal.slice(".ai/".length));
  }
  const { links } = await markdownReferences(source);
  for (const { url } of links) {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url)) continue;
    const targetPath = decodeURIComponent(url.split(/[?#]/, 1)[0]);
    if (!targetPath) continue;
    const target = targetPath.startsWith("/")
      ? `.${targetPath}`
      : `${path.posix.dirname(relative)}/${targetPath}`;
    await add(target);
  }
}

export async function localInstructionContext({ root, checkout, git, stderr }) {
  const index = "instructions/index.md";
  await assertInstructionPath(root, index, true);
  const routes = await readInstructionRoutes({ root, stderr });
  if (!routes) throw new Error("Invalid local instruction index");
  const requiredFiles = new Set([
    index,
    ...routes
      .map((route) => `instructions/${route}`)
      .filter(isLocalInstructionPath),
  ]);
  const files = new Set(requiredFiles);
  const tracked = await git(checkout, ["ls-files", "-z"]);
  if (tracked.exitCode !== 0)
    throw new Error("Could not inspect outgoing instruction index");
  const trackedPaths = new Set(tracked.stdout.split("\0"));
  const trackedContext = new Set(trackedPaths);
  for (const trackedPath of trackedPaths) {
    let parent = path.posix.dirname(trackedPath);
    while (parent !== "." && !trackedContext.has(parent)) {
      trackedContext.add(parent);
      parent = path.posix.dirname(parent);
    }
  }
  const canonicalDocuments = await collectFromRoots(
    checkout,
    REFERENCE_ROOTS,
    isReferenceDocument,
  );
  for (const relative of canonicalDocuments) {
    const file = path.join(checkout, relative);
    if (await isContainedFile(checkout, file)) {
      await addLocalInstructionReferences(
        files,
        trackedContext,
        [root, checkout],
        relative,
        await readFile(file, "utf8"),
      );
    }
  }
  const inputs = new Map();
  for (const relative of files) {
    if (trackedPaths.has(relative)) {
      throw new Error(
        `Outgoing commit tracks local instruction: ${JSON.stringify(relative)}`,
      );
    }
    const directoryInput = await assertInstructionPath(
      root,
      relative,
      true,
      !requiredFiles.has(relative),
    );
    await assertInstructionPath(checkout, relative, false, directoryInput);
    for (const directory of [root, checkout]) {
      const ignored = await git(directory, [
        "check-ignore",
        "-q",
        "--",
        directoryInput ? `${relative}/` : relative,
      ]);
      if (ignored.exitCode !== 0) {
        throw new Error(
          `Expected an ignored local instruction: ${JSON.stringify(relative)}`,
        );
      }
    }
    if (directoryInput) {
      inputs.set(relative, null);
      continue;
    }
    const content = await readFile(path.join(root, relative));
    inputs.set(relative, content);
    if (isReferenceDocument(relative)) {
      await addLocalInstructionReferences(
        files,
        trackedContext,
        [root, checkout],
        relative,
        content.toString("utf8"),
      );
    }
  }
  return inputs;
}

export const validateParentIndex = async ({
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
