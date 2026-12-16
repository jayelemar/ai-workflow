"""Native device inventories, stable selectors and dependency guards."""

import hashlib
import json
import os
import re
import stat
import xml.etree.ElementTree as ET
from pathlib import Path

from common import Target, Unverified, chain, command, mounts, present, text_file
from files import active, contains_mount, directory_marker, in_use, open_paths, regular_marker, safe_relative


UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", re.I)
AVD = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")
PACKAGE = re.compile(r"system-images;android-[A-Za-z0-9_.-]+;[\w-]+;[\w-]+", re.ASCII)
IOS_RUNTIME = re.compile(r"com\.apple\.CoreSimulator\.SimRuntime\.iOS-[\d-]+")
ANDROID_BUSY = re.compile(r"(?:^|[/\s])(?:emulator(?:64[^/\s]*)?|qemu-system[^/\s]*|studio|maestro|appium|detox)(?:$|\s)", re.I | re.M)
IOS_BUSY = re.compile(r"(?:^|[/\s])(?:xcodebuild|simctl|maestro|detox|appium)(?:$|\s)", re.I | re.M)


def reservations(workspace, workflow):
    if workspace.parent.name == ".worktrees":
        workspace = workspace.parent.parent
    script = """
        import {readAllManifests} from './scripts/resources/store.mjs';
        const manifests = await readAllManifests(process.argv[1]);
        const reserved = manifests.flatMap(m => m.resources
          .filter(r => r.state !== 'removed' && ['ios', 'android'].includes(r.provider.type))
          .map(r => {
            const root = m.executions.find(e => e.id === r.executionId).root;
            const roots = [root, m.workspace];
            const avdHomes = roots.map(base =>
              [base, m.plan.replace(/\\/plans\\//, '/artifacts/').slice(0, -3),
              'android-' + r.id, 'avd'].join('/'));
            return { kind: r.provider.type, root: r.provider.sdkRoot ?? r.provider.deviceSet,
              locator: r.locator, pending: r.state === 'pending',
              ...(r.provider.type === 'android' ? {avdHomes} : {}) };
          }));
        process.stdout.write(JSON.stringify(reserved));
    """
    try:
        return json.loads(command("fnm", "exec", "--using=22.23.1", "--", "node", "--input-type=module",
                                  "-e", script, workspace, cwd=workflow))
    except (Unverified, ValueError):
        return None


def kv(path, *, only=None):
    content = text_file(path)
    pairs = {}
    for line in content.splitlines():
        line = line.strip()
        if not line or line.startswith(("#", "!")):
            continue
        key, separator, value = line.partition("=")
        key = key.strip()
        if only is not None and key not in only:
            continue
        if not separator or not key or key in pairs:
            raise Unverified("ambiguous native metadata")
        pairs[key] = value.strip()
    return pairs, hashlib.sha256(content.encode()).hexdigest()


def android_roots(home):
    sdk_settings = {Path(os.environ[key]) for key in ("ANDROID_HOME", "ANDROID_SDK_ROOT") if os.environ.get(key)}
    if len(sdk_settings) > 1:
        raise Unverified("conflicting SDK environment")
    sdk = next(iter(sdk_settings), home / "Library/Android/sdk")
    explicit_profiles = [
        Path(os.environ[key]) / leaf
        for key, leaf in (("ANDROID_USER_HOME", ""), ("ANDROID_PREFS_ROOT", ".android"),
                          ("ANDROID_SDK_HOME", ".android"))
        if os.environ.get(key)
    ]
    fallback_profiles = [
        Path(os.environ[key]) / ".android"
        for key in ("TEST_TMPDIR", "XDG_CONFIG_HOME", "HOME") if os.environ.get(key)
    ]
    default = home / ".android"
    user = next((profile for profile in (*explicit_profiles, *fallback_profiles) if present(profile)), default)
    emulator = Path(os.environ.get("ANDROID_EMULATOR_HOME") or user)
    avd = Path(os.environ.get("ANDROID_AVD_HOME") or emulator / "avd")
    roots = {path / "avd" for path in (*explicit_profiles, *fallback_profiles, default, emulator)}
    return sdk, avd, roots | {avd}



def private_directory(path):
    token = chain(path)
    metadata = path.lstat()
    if metadata.st_uid != os.getuid() or metadata.st_mode & 0o022:
        raise Unverified("provider directory is shared or belongs to another user")
    return token


def sdk_tools(sdk):
    private_directory(sdk)
    choices = [sdk / "cmdline-tools/latest/bin"]
    parent = sdk / "cmdline-tools"
    if directory_marker(parent):
        choices.extend(sorted(
            (p / "bin" for p in parent.iterdir() if re.fullmatch(r"\d+(?:\.\d+)*", p.name)),
            key=lambda p: tuple(map(int, p.parent.name.split("."))), reverse=True
        ))
    choices.append(sdk / "tools/bin")
    for candidate in choices:
        if all(regular_marker(candidate / tool) and os.access(candidate / tool, os.X_OK)
               for tool in ("sdkmanager", "avdmanager")):
            return candidate, tuple(chain(candidate / tool, regular=True) for tool in ("sdkmanager", "avdmanager"))
    raise Unverified("verified Android SDK managers unavailable")


def avd_environment(sdk, root):
    return {**os.environ, "ANDROID_HOME": str(sdk), "ANDROID_SDK_ROOT": str(sdk), "ANDROID_AVD_HOME": str(root)}


def android_device_record(root, name):
    registration = root / f"{name}.ini"
    data = root / f"{name}.avd"
    scope = (private_directory(root), chain(registration, regular=True), private_directory(data))
    ini, ini_hash = kv(registration)
    if ini["path"] != str(data):
        raise Unverified("AVD registration does not match its canonical directory")
    config, config_hash = kv(data / "config.ini")
    if scope != (private_directory(root), chain(registration, regular=True), private_directory(data)):
        raise Unverified("AVD backing identity changed while reading metadata")
    stamp = (scope[0], scope[1], ini_hash, scope[2], config_hash)
    return data, registration, config, stamp


def avds(sdk, root, tools):
    root_token = private_directory(root)
    output = command(tools / "avdmanager", "list", "avd", "-c", env=avd_environment(sdk, root)).decode()
    names = output.split()
    if len(names) != len(set(names)) or any(not AVD.fullmatch(name) for name in names):
        raise Unverified("Android device manager returned an ambiguous list")
    rows = {}
    names_on_disk = {entry.stem for entry in root.iterdir() if entry.suffix in (".ini", ".avd")}
    for name in sorted(names_on_disk | set(names)):
        try:
            if not AVD.fullmatch(name):
                raise Unverified("ambiguous AVD name")
            data, registration, config, stamp = android_device_record(root, name)
            location = Path(config["image.sysdir.1"])
            package = sdk_image(sdk, location if location.is_absolute() else sdk / location)
            if package is None:
                raise Unverified("AVD image metadata is unverified")
            for key in ("sdcard.path", "disk.dataPartition.path", "disk.cachePartition.path"):
                setting = config.get(key)
                if key == "disk.dataPartition.path" and setting == "<temp>":
                    continue
                if setting:
                    location = Path(setting)
                    if ".." in location.parts or not location.is_absolute() or not location.resolve().is_relative_to(data):
                        raise Unverified("AVD includes an external data path")
            rows[name] = (data, registration, package, stamp, name in names)
        except (KeyError, OSError, UnicodeError, ValueError, RuntimeError, Unverified):
            rows[name] = None
    if chain(root) != root_token:
        raise Unverified("AVD home changed")
    return rows


def android_image_stamp(path, package):
    marker = path / "package.xml"
    props = path / "source.properties"
    scope = (chain(path), chain(marker, regular=True), chain(props, regular=True))
    metadata = text_file(marker)
    properties = text_file(props)
    packages = list(ET.fromstring(metadata).iter("localPackage"))
    if len(packages) != 1 or packages[0].get("path") != package:
        raise Unverified("SDK package metadata does not match exact location")
    if scope != (chain(path), chain(marker, regular=True), chain(props, regular=True)):
        raise Unverified("SDK package identity changed while reading metadata")
    return (*scope, hashlib.sha256((metadata + properties).encode()).hexdigest())


def images(sdk):
    rows = {}
    base = sdk / "system-images"
    if not present(base):
        return rows
    chain(base)
    for marker in sorted(base.glob("*/*/*/package.xml")):
        path = marker.parent
        package = ";".join(path.relative_to(sdk).parts)
        if PACKAGE.fullmatch(package):
            try:
                rows[package] = (path, android_image_stamp(path, package))
            except (OSError, UnicodeError, ValueError, ET.ParseError, Unverified):
                continue
    return rows


def directory_quiet(path, mount_points, opened):
    if contains_mount(path, mount_points) or in_use(path, opened):
        return False
    # avdmanager follows its own recursive deletion implementation. Allow only
    # ordinary, same-filesystem entries in the registered AVD directory.
    mount_points_device = path.lstat().st_dev
    good = True
    def failed(_error):
        nonlocal good
        good = False
    for _, dirs, files, descriptor in os.fwalk(path, follow_symlinks=False, onerror=failed):
        for name in (*dirs, *files):
            st = os.stat(name, dir_fd=descriptor, follow_symlinks=False)
            if st.st_dev != mount_points_device or not (stat.S_ISDIR(st.st_mode) or stat.S_ISREG(st.st_mode)):
                return False
    return good


def isolated_android_scope(sdk, primary):
    """An explicitly configured private SDK, emulator profile and AVD tree."""
    if not all(os.environ.get(key) for key in ("ANDROID_AVD_HOME", "ANDROID_USER_HOME", "ANDROID_EMULATOR_HOME")):
        return None
    user = Path(os.environ["ANDROID_USER_HOME"])
    emulator = Path(os.environ["ANDROID_EMULATOR_HOME"])
    base = Path(os.path.commonpath((sdk, primary, user, emulator)))
    if base in (Path("/"), sdk, primary, user, emulator):
        return None
    try:
        token = private_directory(base)
        if base.lstat().st_mode & 0o077:
            return None
        for path in (sdk, primary, user, emulator):
            private_directory(path)
        return base, token
    except (OSError, Unverified):
        return None


def isolated_avd_roots(base):
    """Find alternate AVD homes inside the private provider boundary."""
    roots = set()
    def failed(_error):
        raise Unverified("private AVD home discovery incomplete")
    for parent, dirs, entries in os.walk(base, followlinks=False, onerror=failed):
        directory = Path(parent)
        for name in dirs:
            path = directory / name
            if path.is_symlink():
                raise Unverified("private provider has an unverified directory alias")
            if name.endswith(".avd"):
                roots.add(directory)
        for name in entries:
            if name.endswith(".ini") and regular_marker(directory / name):
                try:
                    metadata, _ = kv(directory / name, only={"path", "path.rel"})
                except (OSError, UnicodeError, Unverified):
                    continue
                if any(path.endswith(".avd") for path in metadata.values()):
                    roots.add(directory)
    return roots


def sdk_image(sdk, location):
    if not location.is_absolute():
        return None
    parts = location.resolve().parts
    depth = len(sdk.parts)
    if len(parts) < depth + 4:
        return None
    prefix = Path(*parts[:depth])
    if prefix != sdk and (not present(prefix) or not prefix.samefile(sdk)):
        return None
    # The real SDK prefix may have a different case or Unicode spelling.
    # Search paths inside a package still depend on the whole package.
    package = ";".join(part.casefold() for part in parts[depth:depth + 4])
    return package if PACKAGE.fullmatch(package) else None



def registration_evidence(sdk, roots, profiles):
    """Collect backing aliases and SDK consumers independent of removability."""
    aliases = {}
    dependencies = {}
    ambiguous = set()
    incomplete = False
    for root in roots:
        try:
            if not present(root):
                continue
            chain(root)
            registrations = list(root.glob("*.ini"))
        except (OSError, Unverified):
            incomplete = True
            continue
        for registration in registrations:
            try:
                metadata, _ = kv(registration, only={"path", "path.rel"})
                backing = Path(metadata.get("path", ""))
                relative = metadata.get("path.rel")
                paths = {backing} if backing.is_absolute() else set()
                if relative:
                    # AvdManager can fall back to the relative path under its
                    # Android profile when the primary path has moved.
                    paths.update(base / relative for base in profiles | {root.parent} if base.is_absolute())
                if not paths:
                    raise Unverified("AVD backing directory unknown")
                existing = set()
                for path in paths:
                    path = path.resolve()
                    exists = present(path)
                    token = chain(path)[-1] if exists else str(path).casefold()
                    aliases.setdefault(token, set()).add(registration)
                    if not exists:
                        continue
                    existing.add(token)
                    config, _ = kv(path / "config.ini", only={"image.sysdir.1", "image.sysdir.2"})
                    if not config.get("image.sysdir.1"):
                        raise Unverified("AVD primary image search path missing")
                    for value in config.values():
                        if not value:
                            continue
                        location = Path(value)
                        package = sdk_image(sdk, location if location.is_absolute() else sdk / location)
                        if package:
                            device = ("android-device", sdk, root, registration.stem)
                            dependencies.setdefault(package.casefold(), set()).add(device)
                if len(existing) > 1:
                    ambiguous.add(registration)
            except (OSError, KeyError, UnicodeError, RuntimeError, ValueError, Unverified):
                incomplete = True
    return aliases, dependencies, ambiguous, incomplete


def android_busy():
    if active(ANDROID_BUSY):
        return True
    processes = command("/bin/ps", "-axo", "args=").decode(errors="replace")
    return re.search(r"com\.android\.sdklib\.tool\.(?:AvdManagerCli|sdkmanager\.SdkManagerCli)", processes) is not None


def android_scope(home, reserved):
    sdk, primary, roots = android_roots(home)
    profiles = {root.parent for root in roots}
    owned = [r for r in reserved or () if r["kind"] == "android"]
    roots.update(Path(p) for r in owned for p in r["avdHomes"])
    scope = isolated_android_scope(sdk, primary)
    if scope:
        try:
            roots.update(isolated_avd_roots(scope[0]))
        except Unverified:
            scope = None
    return sdk, roots, profiles, owned, scope


def android_inventory(home, reserved, mount_points, opened):
    sdk, roots, profiles, owned, scope = android_scope(home, reserved)
    tools, tool_stamp = sdk_tools(sdk)
    aliases, dependencies, ambiguous, incomplete = registration_evidence(sdk, roots, profiles)
    busy = android_busy()
    unknown = reserved is None or incomplete
    registrations = {}
    targets = []
    for root in sorted(roots):
        if not present(root):
            continue
        try:
            registrations[root] = avds(sdk, root, tools)
        except (Unverified, OSError, UnicodeError):
            if not scope or root.is_relative_to(scope[0]):
                unknown = True
    for root, rows in registrations.items():
        for name, row in rows.items():
            if row is None:
                if not scope or root.is_relative_to(scope[0]):
                    unknown = True
                paths = (root / f"{name}.avd", root / f"{name}.ini") if AVD.fullmatch(name) else ()
                targets.append(Target(("android-unverified", root, name), "Android virtual device", "", 9,
                                      (), "", "", paths, "missing or ambiguous native registration"))
                continue
            data, ini, package, stamp, native = row
            key = ("android-device", sdk, root, name)
            dependencies.setdefault(package.casefold(), set()).add(key)
            owned_device = any(
                r["root"] == str(sdk) and (
                    str(root) in r["avdHomes"]
                    or r["locator"] is not None and r["locator"]["name"] == name
                ) for r in owned
            )
            reason = ""
            if owned_device or present(root.parent / "android-owner.json"):
                reason = "reserved to a plan; use cleanup-worktree"
            elif reserved is None:
                reason = "task ownership probe unavailable"
            elif (incomplete or ini in ambiguous or not native
                  or any(entry is None for entry in rows.values())
                  or aliases.get(stamp[3][-1], set()) != {ini}
                  or aliases.get(str(data).casefold(), set()) - {ini}):
                reason = "registration, backing-data aliases or task ownership unverified"
            elif busy or any(data.glob("*.lock")) or in_use(ini, opened) or not directory_quiet(data, mount_points, opened):
                reason = "active consumer or unsafe AVD data"
            elif not safe_relative(Path(name)):
                reason = "unsafe native selector"
            targets.append(Target(key, "Android virtual device", name, 2, (tool_stamp, stamp),
                                  "Android AVD Manager delete avd --name " + name,
                                  "Permanently removes guest app data, settings and snapshots.",
                                  (data, ini), reason, scope=str(root),
                                  details={"image": package, "registered": native},
                                  snapshots=data / "snapshots"))
    for package, (path, stamp) in images(sdk).items():
        dependents = tuple(sorted(dependencies.get(package.casefold(), ())))
        reason = ""
        if reserved is None:
            reason = "task ownership probe unavailable"
        elif unknown or scope is None:
            reason = "SDK consumer scope or AVD dependency view incomplete"
        elif busy or not directory_quiet(path, mount_points, opened):
            reason = "active Android consumer or unsafe SDK package"
        elif any(r["root"] == str(sdk) and (r["locator"] is None
                 or r["locator"]["systemImage"] == package) for r in owned):
            reason = "plan-owned Android device uses this SDK"
        targets.append(Target(("android-image", sdk, package), "Android system image", package, 3,
                              (tool_stamp, stamp, scope), "Android SDK Manager --uninstall " + package,
                              "Re-download the image to create matching AVDs.", (path,), reason,
                              dependencies=dependents, scope=str(sdk),
                              details={"dependentRegistrations": len(dependents),
                                       "reviewRoute": "Android Studio > SDK Manager"}))
    if unknown:
        targets.append(Target(("android-incomplete",), "Android registration inventory", "", 9, (), "", "",
                              blocker="one or more registrations or ownership records are unavailable"))
    return targets


def simulator_tool():
    resolved = Path(os.fsdecode(command("xcrun", "--find", "simctl").rstrip(b"\n")))
    return chain(resolved, regular=True)


def sim(*args, device_set=None):
    return command("xcrun", "simctl", *(("--set", device_set) if device_set else ()), *args)


def ios_devices(device_set):
    token = chain(device_set)
    view = json.loads(sim("list", "devices", "--json", device_set=device_set))["devices"]
    if not isinstance(view, dict) or not all(isinstance(rows, list) for rows in view.values()):
        raise Unverified("CoreSimulator device inventory incomplete")
    result = {}
    for runtime, rows in view.items():
        for row in rows:
            if not isinstance(row, dict):
                raise Unverified("CoreSimulator device has an unsupported shape")
            udid = row.get("udid")
            if not isinstance(udid, str) or not UUID.fullmatch(udid) or udid.upper() in result:
                raise Unverified("CoreSimulator device identity ambiguous")
            result[udid.upper()] = (runtime, row)
    if chain(device_set) != token:
        raise Unverified("CoreSimulator device set changed")
    return result


def runtime_dry_run(uuid):
    output = sim("runtime", "delete", "--dry-run", uuid).decode().strip().splitlines()
    return (len(output) == 1 and bool(re.fullmatch(
        rf"Would delete [A-Z]: {re.escape(uuid)} iOS \([^\r\n]+\) \([A-Za-z ]+\)", output[0], re.I
    )))


def ios_activity(root, default, udid):
    processes = command("/bin/ps", "-axo", "pid=,comm=").decode().splitlines()
    for process in processes:
        pid, _, executable = process.strip().partition(" ")
        if not pid.isdecimal() or not IOS_BUSY.search(executable):
            continue
        arguments = command("/bin/ps", "-p", pid, "-o", "args=", allowed=(0, 1)).decode(errors="replace")
        if not arguments:
            continue
        if udid.casefold() in arguments.casefold() or str(root) in arguments:
            return True
        # These clients normally operate on the default set. simctl can
        # instead open an explicit set, and list is read-only in either set.
        if Path(executable.strip()).name == "simctl" and (
                re.search(r"(?:^|\s)list(?:\s|$)", arguments) or " --set " in arguments):
            continue
        if root == default:
            return True
    return False


def ios_inventory(home, selected_set, reserved, mount_points, opened):
    default = home / "Library/Developer/CoreSimulator/Devices"
    owned = [r for r in reserved or () if r["kind"] == "ios"]
    sets = {default, selected_set or default, *(Path(r["root"]) for r in owned)}
    tool = simulator_tool()
    reports = []
    dependencies = {}
    for root in sorted(sets):
        if not present(root):
            continue
        try:
            rows = ios_devices(root)
        except (Unverified, OSError, KeyError, ValueError, TypeError):
            reports.append(Target(("ios-incomplete", root), "iOS device set", "", 9, (), "", "",
                                  blocker="device set inventory unavailable"))
            continue
        for udid, (runtime, row) in rows.items():
            key = ("ios-device", root, udid)
            dependencies.setdefault(runtime, []).append(key)
            if not IOS_RUNTIME.fullmatch(runtime):
                continue
            data = root / udid
            reason = ""
            stamp = ()
            owned_device = any(r["root"] == str(root) and (r["locator"] is None or
                               r["locator"]["udid"].upper() == udid) for r in owned)
            try:
                private_directory(root)
                stamp = (tool, chain(data), chain(data / "device.plist", regular=True), runtime, row.get("deviceTypeIdentifier"))
                if (owned_device or present(data / "data/.task-resources-owner.json")
                        or present(data / ".task-resources-owner.json")):
                    reason = "reserved to a plan; use cleanup-worktree"
                elif reserved is None:
                    reason = "task ownership probe unavailable"
                elif root not in (default, selected_set) or row.get("dataPath") != str(data / "data"):
                    reason = "device set or task ownership unverified"
                elif row.get("state") != "Shutdown" or in_use(data, opened) or ios_activity(root, default, udid):
                    reason = "device active or simulator test activity detected"
                elif contains_mount(data, mount_points):
                    reason = "mounted data in device directory"
            except (Unverified, OSError):
                reason = "device path unavailable or unsafe"
            reports.append(Target(key, "iOS simulator", udid, 2, stamp, "simctl delete " + udid,
                                  "Permanently removes guest apps, settings and data.", (data,), reason, scope=str(root), details={"state": row.get("state"), "runtime": runtime}))
    runtimes = json.loads(sim("runtime", "list", "--json"))
    if not isinstance(runtimes, dict):
        runtimes = {}
        reports.append(Target(("ios-runtime-incomplete",), "iOS runtimes", "", 9, (), "", "",
                              blocker="CoreSimulator runtime inventory incomplete"))
    for identifier, row in runtimes.items():
        if not isinstance(row, dict):
            continue
        runtime = row.get("runtimeIdentifier")
        if not isinstance(runtime, str) or not IOS_RUNTIME.fullmatch(runtime):
            continue
        uuid = row.get("identifier")
        if not isinstance(uuid, str) or not UUID.fullmatch(uuid) or uuid.upper() != identifier.upper():
            continue
        uuid = uuid.upper()
        size = row.get("sizeBytes")
        exact = False
        if row.get("deletable") is True:
            try:
                exact = runtime_dry_run(uuid)
            except (Unverified, UnicodeError):
                pass
        # --set scopes device selectors. Runtime operations remain global,
        # and the dry run does not enumerate or lock dependent device sets.
        reports.append(Target(("ios-runtime", uuid), "iOS runtime", uuid, 3, (),
                              "Review the runtime in Xcode Settings", "Re-download the matching simulator runtime.",
                              blocker="CoreSimulator cannot verify the complete runtime dependency scope",
                              dependencies=tuple(dependencies.get(runtime, ())),
                              provider_bytes=size if type(size) is int and size >= 0 else None,
                              details={"runtime": runtime, "runtimeUUID": uuid, "exactDryRun": exact,
                                       "dependentRegistrations": len(dependencies.get(runtime, ())),
                                       "reviewRoute": "Xcode > Settings > Components"}))
    return reports


def require_ios_target(target, home, reserved):
    _, device_set, udid = target.key
    if not UUID.fullmatch(udid) or simulator_tool() != target.observation[0]:
        raise Unverified("invalid device selector or provider changed")
    data = device_set / udid
    ownership = reserved()
    row = ios_devices(device_set).get(udid)
    if (contains_mount(data, mounts()) or in_use(data, open_paths())
            or ios_activity(device_set, home / "Library/Developer/CoreSimulator/Devices", udid)
            or ownership is None or any(r["kind"] == "ios" and r["root"] == str(device_set)
                and (r["locator"] is None or r["locator"]["udid"].upper() == udid) for r in ownership)
            or present(data / "data/.task-resources-owner.json") or present(data / ".task-resources-owner.json")):
        raise Unverified("iOS simulator scope, ownership or activity changed")
    private_directory(device_set)
    if (row is None or row[0] != target.observation[3] or row[1].get("state") != "Shutdown"
            or row[1].get("deviceTypeIdentifier") != target.observation[4]
            or row[1].get("dataPath") != str(data / "data") or chain(data) != target.observation[1]
            or chain(data / "device.plist", regular=True) != target.observation[2]):
        raise Unverified("iOS simulator scope, ownership or activity changed")


def require_android_target(target, home, reserved):
    _, sdk, *_ = target.key
    rows = android_inventory(home, reserved(), mounts(), open_paths())
    current = next((item for item in rows if item.key == target.key), None)
    if (current is None or current.blocker or current.dependencies
            or current.observation != target.observation or android_busy()):
        raise Unverified("Android scope, ownership, dependency or activity changed")
    _, stamp = sdk_tools(sdk)
    if stamp != target.observation[0]:
        raise Unverified("Android SDK managers changed")


def require_android_dispatch(target, home, reserved):
    """Check live registration evidence and exact identity after the slower inventory."""
    kind, sdk, *args = target.key
    ownership = reserved()
    current_sdk, roots, profiles, owned, scope = android_scope(home, ownership)
    if ownership is None or current_sdk != sdk:
        raise Unverified("Android ownership or scope changed before dispatch")
    aliases, dependencies, ambiguous, incomplete = registration_evidence(sdk, roots, profiles)
    if incomplete:
        raise Unverified("Android registration evidence changed before dispatch")
    if kind == "android-device":
        root, name = args
        path, ini = target.paths
        if (root not in roots or ini in ambiguous
                or aliases.get(target.observation[1][3][-1], set()) != {ini}
                or aliases.get(str(path).casefold(), set()) - {ini}
                or present(root.parent / "android-owner.json")
                or any(str(root) in r["avdHomes"] or
                       (r["root"] == str(sdk) and r["locator"] and r["locator"]["name"] == name) for r in owned)):
            raise Unverified("AVD aliases or ownership changed before native delete")
    else:
        image, = args
        path, = target.paths
        ini = None
        if (scope != target.observation[2] or dependencies.get(image.casefold())
                or any(r["root"] == str(sdk) and (r["locator"] is None
                       or r["locator"]["systemImage"] == image) for r in owned)):
            raise Unverified("SDK image scope or dependencies changed before uninstall")

    # Rewalk the exact tree and sample live use after native inventory and
    # registration discovery, which can take long enough for consumers to start.
    if not directory_quiet(path, set(), ()):
        raise Unverified("Android target tree changed before dispatch")
    mount_points, opened = mounts(), open_paths()
    if (contains_mount(path, mount_points) or in_use(path, opened)
            or (ini is not None and (in_use(ini, opened) or any(path.glob("*.lock"))))
            or android_busy()):
        raise Unverified("Android target became busy or mounted before dispatch")
    tools, tool_stamp = sdk_tools(sdk)
    if tool_stamp != target.observation[0]:
        raise Unverified("Android SDK managers changed before dispatch")
    if kind == "android-device":
        _, _, _, stamp = android_device_record(root, name)
        if stamp != target.observation[1]:
            raise Unverified("AVD identity changed before native delete")
    else:
        try:
            stamp = android_image_stamp(path, image)
        except ET.ParseError:
            raise Unverified("SDK package metadata changed before uninstall") from None
        if stamp != target.observation[1]:
            raise Unverified("SDK image identity changed before uninstall")
    return tools


def apply(target, *, home, reserved, before_mutation=None):
    kind, *args = target.key
    if target.blocker or target.dependencies:
        raise Unverified("provider prerequisites changed")
    if kind == "ios-device":
        device_set, udid = args
        require_ios_target(target, home, reserved)
        if before_mutation is not None:
            before_mutation()
            require_ios_target(target, home, reserved)
        sim("delete", udid, device_set=device_set)
    elif kind in ("android-device", "android-image"):
        sdk, *_ = args
        require_android_target(target, home, reserved)
        if before_mutation is not None:
            before_mutation()
            # The capacity probe can block on diskutil. Recheck authorization
            # evidence before issuing a native operation by name.
            require_android_target(target, home, reserved)
        if kind == "android-device":
            root, name = args[1:]
            if not AVD.fullmatch(name):
                raise Unverified("invalid AVD selector")
            tools = require_android_dispatch(target, home, reserved)
            command(tools / "avdmanager", "delete", "avd", "--name", name, env=avd_environment(sdk, root))
        else:
            image, = args[1:]
            if not PACKAGE.fullmatch(image):
                raise Unverified("invalid SDK package selector")
            tools = require_android_dispatch(target, home, reserved)
            command(tools / "sdkmanager", f"--sdk_root={sdk}", "--uninstall", image, timeout=120)
    else:
        raise Unverified("unsupported provider action")


def snapshot(target):
    kind, *args = target.key
    if kind == "ios-device":
        root, _ = args
        return {udid: (runtime, chain(root / udid)) for udid, (runtime, _) in ios_devices(root).items()}
    if kind == "android-device":
        sdk, root, _ = args
        return {name: row[3] if row else None for name, row in avds(sdk, root, sdk_tools(sdk)[0]).items()}
    if kind == "android-image":
        return {package: metadata[1] for package, metadata in images(args[0]).items()}
    raise Unverified("unsupported provider verification")


def post_state(target, before):
    selector = target.key[-1]
    after = snapshot(target)
    absent = selector not in after and all(not present(path) for path in target.paths)
    prior_neighbors = {key: token for key, token in before.items() if key != selector}
    later_neighbors = {key: token for key, token in after.items() if key != selector}
    return {"targetState": "absent" if absent else "present",
            "neighborsPreserved": selector in before and later_neighbors == prior_neighbors}
