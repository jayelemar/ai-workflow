"""Inventory and descriptor-relative removal for generated directories."""

import ctypes
import json
import os
import plistlib
import re
import secrets
import stat
from pathlib import Path
from xml.parsers.expat import ExpatError

from common import Target, Unverified, chain, command, file_bytes, identity, mounts, present, text_file


DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
SAFE_COMPONENT = re.compile(r"[\w .+@()-]{1,160}", re.ASCII)
PROTECTED = re.compile(
    r"(^\.(git|hg|svn|ssh|aws|gnupg|codex.*|env($|\..*)|npmrc|yarnrc.*)$)"
    r"|(^credentials$)|\.(pem|key|p12|keychain|mobileprovision)$", re.I
)


def active(pattern):
    processes = command("/bin/ps", "-axo", "pid=,comm=").decode().splitlines()
    for process in processes:
        pid, _, executable = process.strip().partition(" ")
        if pid != str(os.getpid()) and pattern.search(executable.strip()):
            return True
    return False


def open_paths():
    output = command("/usr/sbin/lsof", "-nP", "-a", "-u", str(os.getuid()), "-p", f"^{os.getpid()}", "-Fn", allowed=(0, 1))
    return tuple(Path(line[1:]) for line in output.decode(errors="surrogateescape").splitlines()
                 if line.startswith("n/"))


def in_use(path, opened):
    return any(item == path or path in item.parents for item in opened)


def contains_mount(path, mount_points):
    return any(item == path or path in item.parents for item in mount_points)


def git(root, *args):
    environment = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    environment.update(GIT_OPTIONAL_LOCKS="0", GIT_NO_REPLACE_OBJECTS="1",
                       GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null")
    return command("git", "-C", root, *args, env=environment)


def tracked(root, relative):
    return git(root, "ls-files", "-z", "--", f":(icase,literal){relative}")


def committed_or_tracked(root, relative):
    if tracked(root, relative):
        return True
    target = str(relative).casefold()
    return any(
        name == target or name.startswith(target + "/")
        for name in (os.fsdecode(item).casefold()
                     for item in git(root, "ls-tree", "-rz", "--name-only", "HEAD").split(b"\0") if item)
    )


def generated(root, relative):
    if committed_or_tracked(root, relative):
        return False
    try:
        return bool(git(root, "check-ignore", "--no-index", "--", str(relative)))
    except Unverified:
        return False


def git_protected(path):
    for ancestor in path.parents:
        if present(ancestor / ".git"):
            root = Path(os.fsdecode(git(ancestor, "rev-parse", "--show-toplevel").rstrip(b"\n")))
            if root != ancestor or committed_or_tracked(root, path.relative_to(root)):
                return True
    return False


def config(root, name):
    try:
        return present(root / name) and bool(tracked(root, name))
    except (OSError, Unverified):
        return False


def regular_marker(path):
    try:
        chain(path, regular=True)
        return True
    except (OSError, Unverified):
        return False


def directory_marker(path):
    try:
        chain(path)
        return True
    except (OSError, Unverified):
        return False


def xcode_output(path):
    return (directory_marker(path / "Build" / "Products")
            or directory_marker(path / "Index.noindex" / "DataStore"))


def derived_data(path):
    # Xcode stamps each child with its origin. The origin is never reported.
    try:
        metadata = plistlib.loads(file_bytes(path / "info.plist"))
        return isinstance(metadata, dict) and isinstance(metadata.get("WorkspacePath"), str) and (
            xcode_output(path) or directory_marker(path / "Logs" / "Build")
        )
    except (OSError, UnicodeError, Unverified, ValueError, plistlib.InvalidFileException, ExpatError):
        return False


def safe_relative(relative):
    return all(SAFE_COMPONENT.fullmatch(part) for part in relative.parts)


def children(path):
    if not directory_marker(path):
        return ()
    try:
        return sorted(path.iterdir())
    except OSError:
        return ()


def project_roots(workspace):
    roots = [workspace]
    roots.extend(p for p in children(workspace) if not p.name.startswith(".") and p.name != "node_modules")
    for candidate in roots[:64]:
        try:
            chain(candidate)
            if Path(os.fsdecode(git(candidate, "rev-parse", "--show-toplevel").rstrip(b"\n"))) == candidate:
                yield candidate
        except (OSError, Unverified):
            continue


def report(area, path, blocker="report only"):
    return Target(("report", area, path), area, "", 9, (), "", "", (path,), blocker)


def file_target(area, path, relative, tier, impact, provenance, blockers, mount_points, opened,
                *, consumer_pattern, scope="home"):
    blocker = ""
    observed = ()
    try:
        observed = chain(path)
        if (not safe_relative(relative) or not provenance or contains_mount(path, mount_points)
                or git_protected(path)):
            blocker = "generated scope or mount safety unverified"
        elif blockers or in_use(path, opened):
            blocker = "active consumer or idle state unverified"
    except (OSError, Unverified):
        blocker = "path inaccessible or unsafe"
    return Target(("files", area, path), area, str(relative), tier, observed,
                  "Remove the exact generated directory", impact, (path,), blocker,
                  scope=scope, consumer_pattern=consumer_pattern)


def local_playwright_browsers(modules):
    if not directory_marker(modules):
        return []

    def unavailable(_):
        raise Unverified("project dependency tree could not be fully inspected")

    browsers = []
    # A package manager may nest its own copy of playwright-core anywhere
    # under the dependency tree. A symlink destination survives tree removal.
    for parent, dirs, _ in os.walk(modules, followlinks=False, onerror=unavailable):
        package = Path(parent)
        if package.name == "playwright-core" and ".local-browsers" in dirs:
            path = package / ".local-browsers"
            if directory_marker(path):
                browsers.append(path)
            dirs.remove(".local-browsers")
    return sorted(browsers)


def project_targets(workspace, mount_points, opened):
    for root in project_roots(workspace):
        yield report("Git metadata and worktrees", root / ".git")
        package = {}
        if config(root, "package.json"):
            try:
                package = json.loads(text_file(root / "package.json"))
                if not isinstance(package, dict):
                    package = {}
            except (OSError, UnicodeError, Unverified, ValueError):
                pass
        dependencies = {name for field in ("dependencies", "devDependencies")
                        if isinstance(package.get(field), dict) for name in package[field]}
        js_consumers = re.compile(r"(?:^|[/\s])(?:node|npm|pnpm|yarn|watchman|electron|metro)(?:$|\s)", re.I | re.M)
        build_consumers = re.compile(r"xcodebuild|XCBBuildService|swift-build|GradleDaemon|/java$|electron|metro", re.I | re.M)
        js_busy = active(js_consumers)
        build_busy = active(build_consumers)
        expo = root / ".expo"
        if present(expo):
            yield report("Expo settings and other state", expo, "only individually verified build outputs qualify")
        candidates = [(".expo/" + path.name, "Expo build", "expo" in dependencies and xcode_output(path))
                      for path in children(expo)]
        # Configuration plus an output-specific marker avoids offering generic dist/build directories.
        gradle = any(config(root, f) for f in ("settings.gradle", "settings.gradle.kts", "build.gradle", "build.gradle.kts"))
        candidates.extend([
            ("build", "Gradle build", gradle and directory_marker(root / "build" / "outputs")),
            ("coverage", "Test coverage", any(config(root, name) for name in (
                "jest.config.js", "jest.config.cjs", "jest.config.ts", "vitest.config.ts"
            )) and regular_marker(root / "coverage" / "lcov.info")),
            ("dist", "Electron packaging", "electron" in dependencies
             and "electron-builder" in dependencies and regular_marker(root / "dist" / "builder-effective-config.yaml")),
        ])
        managers = {
            "package-lock.json": regular_marker(root / "node_modules" / ".package-lock.json"),
            "pnpm-lock.yaml": regular_marker(root / "node_modules" / ".modules.yaml"),
            "yarn.lock": regular_marker(root / "node_modules" / ".yarn-state.yml")
            or regular_marker(root / "node_modules" / ".yarn-integrity"),
        }
        reinstallable = bool(package) and any(marker and config(root, lock) for lock, marker in managers.items())
        pnp = any(present(root / name) for name in (".pnp.cjs", ".pnp.js", ".pnp.data.json"))
        modules = root / "node_modules"
        browser_blocker = ""
        try:
            browsers = local_playwright_browsers(modules)
        except Unverified as error:
            browsers = []
            browser_blocker = str(error)
        for browser in browsers:
            yield report("Project-local Playwright browsers", browser,
                         "browser installation requires separate review and restoration")
        install_impact = "Reinstall from the tracked lockfile. Local edits inside the dependency tree will be lost."
        if browsers or os.environ.get("PLAYWRIGHT_BROWSERS_PATH") == "0":
            install_impact += (" Restore project-local browsers separately by running the project's Playwright "
                               "install command with PLAYWRIGHT_BROWSERS_PATH=0.")
        candidates.append(("node_modules", "Project dependencies", reinstallable and not pnp))
        for relative, area, proof in candidates:
            path = root / relative
            if not present(path):
                continue
            is_modules = relative == "node_modules"
            target = file_target(area, path, root.relative_to(workspace) / relative, 1 if is_modules else 0,
                                 install_impact if is_modules else "Rebuild or regenerate the output before its next use.",
                                 proof and generated(root, relative), js_busy if is_modules else build_busy,
                                 mount_points, opened, scope="workspace",
                                 consumer_pattern=js_consumers if is_modules else build_consumers)
            if is_modules and browser_blocker and not target.blocker:
                target.blocker = browser_blocker
            yield target
        for relative in (".yarn/cache", ".meteor/local", ".gradle", ".expo", "tmp"):
            path = root / relative
            if relative != ".expo" and present(path):
                yield report("Project runtime and temporary state", path,
                             "Plug’n’Play runtime archives are protected" if pnp and relative == ".yarn/cache"
                             else "provenance or consumers unverified")


def tool_path(args, base, fallback=None):
    try:
        env = {**os.environ, "COREPACK_ENABLE_NETWORK": "0", "COREPACK_ENABLE_AUTO_PIN": "0",
               "HOMEBREW_NO_AUTO_UPDATE": "1", "YARN_ENABLE_TELEMETRY": "0"}
        value = Path(os.fsdecode(command(*args, cwd=base, env=env, timeout=8).strip()))
        if value.is_absolute() and ".." not in value.parts:
            return value
    except Unverified:
        pass
    return fallback


def downloads(home, mount_points, opened):
    cache = home / "Library/Caches"
    xdg = Path(os.environ.get("XDG_CACHE_HOME") or home / ".cache")
    npm = tool_path(("npm", "--logs-max=0", "config", "get", "cache"), home)
    brew = tool_path(("brew", "--cache"), home)
    uv = tool_path(("uv", "cache", "dir"), home)
    electron = Path(os.environ.get("ELECTRON_CACHE") or cache / "electron")
    yarn = tool_path(("yarn", "config", "get", "cacheFolder"), home)
    pnpm = tool_path(("pnpm", "config", "get", "store-dir"), home)
    for area, path in (
        ("pnpm store", pnpm or home / "Library/pnpm/store"),
        ("Yarn archives", yarn or cache / "Yarn"),
        ("Yarn global archives", home / ".yarn/berry/cache"),
        ("Gradle cache", Path(os.environ.get("GRADLE_USER_HOME") or home / ".gradle") / "caches"),
        ("Playwright browsers", Path(os.environ.get("PLAYWRIGHT_BROWSERS_PATH") or cache / "ms-playwright")),
        ("Meteor tools", home / ".meteor"),
        ("uv unpacked package store", (uv or xdg / "uv") / "archive-v0"),
    ):
        if path.is_absolute():
            yield report(area, path, "consumer or exact removal set unverified")
    operations = (
        ("npm downloads", (npm or home / ".npm") / "_cacache", home / ".npm/_cacache",
         "content-v2", npm is not None, r"(?:node|npm|npx)"),
        ("uv wheel downloads", (uv or xdg / "uv") / "wheels-v5", xdg / "uv/wheels-v5",
         None, uv is not None and regular_marker(uv / "CACHEDIR.TAG"), r"(?:uv|uvx|python[^/\s]*)"),
        ("CocoaPods downloads", cache / "CocoaPods/Pods", cache / "CocoaPods/Pods",
         None, regular_marker(cache / "CocoaPods/Pods/VERSION"), r"(?:ruby|pod|xcodebuild)"),
        ("Homebrew downloads", (brew or cache / "Homebrew") / "downloads", cache / "Homebrew/downloads",
         None, brew is not None, r"(?:brew|ruby|curl)"),
        ("Electron binary downloads", electron, cache / "electron",
         None, any(directory_marker(e) for e in children(electron) if re.fullmatch(r"[a-f0-9]{64}", e.name)),
         r"(?:node|npm|pnpm|yarn|electron)"),
    )
    for area, actual, expected, marker, proof, consumer in operations:
        if not present(actual):
            yield report(area, actual, "cache unavailable")
        elif actual != expected or not actual.is_relative_to(home):
            yield report(area, actual, "custom cache root requires ownership and consumer evidence")
        else:
            consumers = re.compile(r"(?:^|[/\s])" + consumer + r"(?:$|\s)", re.I | re.M)
            yield file_target(area, actual, actual.relative_to(home), 1, "Download these artifacts again on demand.",
                              proof and (not marker or directory_marker(actual / marker)),
                              active(consumers), mount_points, opened, consumer_pattern=consumers)


def inventory(workspace, home, mount_points, opened):
    derived = home / "Library/Developer/Xcode/DerivedData"
    custom = tool_path(("/usr/bin/defaults", "read", "com.apple.dt.Xcode",
                        "IDECustomDerivedDataLocation"), home)
    if custom and custom != derived:
        yield report("Custom Xcode DerivedData", custom, "custom root needs verified project ownership")
    if not directory_marker(derived):
        yield report("Xcode DerivedData", derived, "default DerivedData unavailable")
    consumers = re.compile(r"(?:^|[/\s])(?:Xcode|xcodebuild|XCBBuildService|swift-build)(?:$|\s)", re.I | re.M)
    busy = active(consumers)
    for path in children(derived):
        yield file_target("Xcode DerivedData", path, path.relative_to(home), 0,
                          "Rebuild and reindex the workspace.", derived_data(path),
                          busy, mount_points, opened, consumer_pattern=consumers)
    yield from project_targets(workspace, mount_points, opened)
    yield from downloads(home, mount_points, opened)
    for area, path in (
        ("Personal pictures and Photos", home / "Pictures"), ("Personal downloads", home / "Downloads"),
        ("Personal documents", home / "Documents"), ("Personal movies", home / "Movies"),
        ("Personal music", home / "Music"), ("Temporary files", Path(os.environ.get("TMPDIR") or "/private/tmp").resolve()),
        ("Project repositories and worktrees", workspace), ("Codex state", home / ".codex"),
    ):
        yield report(area, path)


def check_entry(name, details):
    if PROTECTED.search(name) or not (
        stat.S_ISDIR(details.st_mode) or stat.S_ISREG(details.st_mode) or stat.S_ISLNK(details.st_mode)
    ):
        raise Unverified("protected metadata or unsupported file type in target")


def walk(descriptor, device, *, remove):
    with os.scandir(descriptor) as items:
        names = [entry.name for entry in items]
    for name in names:
        details = os.stat(name, dir_fd=descriptor, follow_symlinks=False)
        check_entry(name, details)
        if details.st_dev != device:
            raise Unverified("mount detected in target")
        is_dir = stat.S_ISDIR(details.st_mode)
        if is_dir:
            child = os.open(name, DIRECTORY, dir_fd=descriptor)
            try:
                if identity(os.fstat(child)) != identity(details):
                    raise Unverified("child identity changed")
                walk(child, device, remove=remove)
            finally:
                os.close(child)
        if remove:
            if identity(os.stat(name, dir_fd=descriptor, follow_symlinks=False)) != identity(details):
                raise Unverified("child changed during removal")
            (os.rmdir if is_dir else os.unlink)(name, dir_fd=descriptor)


def parent_descriptor(path, observed):
    fd = os.open("/", DIRECTORY)
    try:
        if identity(os.fstat(fd)) != observed[0]:
            raise Unverified("root identity changed")
        for name, token in zip(path.parent.parts[1:], observed[1:-1]):
            child = os.open(name, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
            if identity(os.fstat(fd)) != token:
                raise Unverified("ancestor identity changed")
        return fd
    except BaseException:
        os.close(fd)
        raise


def rename_exclusive(from_fd, name, to_fd, destination):
    # Darwin RENAME_EXCL prevents a concurrent replacement from being overwritten.
    rename = ctypes.CDLL(None, use_errno=True).renameatx_np
    rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    if rename(from_fd, os.fsencode(name), to_fd, os.fsencode(destination), 4):
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def preflight(target, mount_points):
    path, = target.paths
    if target.blocker or target.key[0] != "files" or chain(path) != target.observation:
        raise Unverified("stale filesystem scope")
    if contains_mount(path, mount_points):
        raise Unverified("mount detected in target")
    parent = parent_descriptor(path, target.observation)
    try:
        directory = os.open(path.name, DIRECTORY, dir_fd=parent)
        try:
            observed = os.fstat(directory)
            if identity(observed) != target.observation[-1] or observed.st_dev != os.fstat(parent).st_dev:
                raise Unverified("target identity or mount changed")
            walk(directory, observed.st_dev, remove=False)
        finally:
            os.close(directory)
    finally:
        os.close(parent)


def require_idle_root(path, target):
    if (chain(path) != target.observation or in_use(path, open_paths())
            or contains_mount(path, mounts()) or git_protected(path)
            or (target.consumer_pattern is not None and active(target.consumer_pattern))):
        raise Unverified("target changed or became active")


def remove(target, *, before_mutation=None):
    path, = target.paths
    if target.blocker or target.key[0] != "files" or chain(path) != target.observation:
        raise Unverified("stale filesystem scope")
    if contains_mount(path, mounts()):
        raise Unverified("mount detected in target")
    parent = parent_descriptor(path, target.observation)
    temporary = ".cleanup-storage-" + secrets.token_hex(12)
    workspace = selected = None
    moved = False
    try:
        selected = os.open(path.name, DIRECTORY, dir_fd=parent)
        st = os.fstat(selected)
        if identity(st) != target.observation[-1] or os.fstat(parent).st_dev != st.st_dev:
            raise Unverified("target identity or mount changed")
        walk(selected, st.st_dev, remove=False)
        require_idle_root(path, target)
        if before_mutation is not None:
            before_mutation()
            require_idle_root(path, target)
        os.mkdir(temporary, 0o700, dir_fd=parent)
        workspace = os.open(temporary, DIRECTORY, dir_fd=parent)
        workspace_token = identity(os.fstat(workspace))
        rename_exclusive(parent, path.name, workspace, "target")
        moved = True
        isolated = os.stat("target", dir_fd=workspace, follow_symlinks=False)
        if (identity(isolated) != identity(st)
                or chain(path.parent) != target.observation[:-1]
                or present(path)):
            raise Unverified("target or ancestor substituted")
        walk(selected, st.st_dev, remove=True)
        os.rmdir("target", dir_fd=workspace)
        moved = False
    finally:
        try:
            if moved:
                try:
                    rename_exclusive(workspace, "target", parent, path.name)
                except OSError:
                    location = f"{target.location}/../{temporary}/target"
                    raise Unverified(f"restoration blocked; isolated data retained at {location}") from None
            if workspace is not None:
                observed = os.stat(temporary, dir_fd=parent, follow_symlinks=False)
                if identity(observed) != workspace_token:
                    raise Unverified("isolation directory identity changed")
                os.rmdir(temporary, dir_fd=parent)
        finally:
            for fd in (selected, workspace, parent):
                if fd is not None:
                    os.close(fd)
    if present(path):
        raise Unverified("path present after removal")


def neighbors(target):
    path, = target.paths
    # Record IDs without displaying names or neighboring contents.
    return {p: identity(p.lstat()) for p in path.parent.iterdir() if p != path}


def verify_neighbors(before):
    return all(present(path) and identity(path.lstat()) == token for path, token in before.items())
