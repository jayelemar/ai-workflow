"""Disposable filesystem boundary checks and deterministic provider scenarios."""

import contextlib
import json
import importlib.util
import os
import plistlib
import re
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

sys.dont_write_bytecode = True
script = Path(__file__).resolve().parents[1] / "cleanup-storage.py"
module_spec = importlib.util.spec_from_file_location("cleanup_storage", script)
cleanup = importlib.util.module_from_spec(module_spec)
module_spec.loader.exec_module(cleanup)
import devices
import files
from common import Sizes, Target, Unverified, chain, command, units


class FixtureHost:
    def __init__(self, rows, *, native=False):
        self.rows = rows
        self.free = 1000
        self.writes = []
        self.fail = None
        self.native = native

    def capacity(self):
        return {"identity": "fixture", "available": units(self.free)}

    def inventory(self, *, measure):
        return self.rows.copy(), {}

    def preview_blocker(self, target, mount_points):
        return cleanup.Host.preview_blocker(self, target, mount_points)

    def before(self, target):
        return files.neighbors(target) if self.native else None

    def mutate(self, target, *, before_mutation):
        if self.native:
            files.remove(target, before_mutation=before_mutation)
        else:
            before_mutation()
        self.writes.append(target.key)
        if self.fail:
            raise Unverified(self.fail)
        self.rows.remove(target)
        self.free += 512

    def post_state(self, target, before):
        if self.native:
            present = target.paths[0].exists()
            neighbors = files.verify_neighbors(before)
        else:
            present = target in self.rows
            neighbors = True
        return {"targetState": "present" if present else "absent", "neighborsPreserved": neighbors}

    def absent(self, target):
        return self.native and not target.paths[0].exists()


def fixture_row(name, tier=0, **kwargs):
    return Target(("fixture", name), "generated", name, tier, (name,), "remove", "rebuild", **kwargs)


def choose(session, *numbers):
    session.request({"op": "audit"})
    return session.request({"op": "select", "numbers": list(numbers)})


def decide(session, stage, answer="CONFIRM CLEANUP"):
    return session.request({"op": "decide", "stage": stage, "answer": answer})


@contextlib.contextmanager
def probe_paths(native=False):
    if native:
        yield
    else:
        with patch.object(cleanup, "mounts", return_value={Path("/")}):
            yield


class SessionTests(unittest.TestCase):
    def test_exact_current_approval_refresh_and_next_stage(self):
        first, second = fixture_row("a", recovery=512), fixture_row("b", 1)
        host = FixtureHost([second, first])
        session = cleanup.Conversation(host)
        with probe_paths():
            result = choose(session, 2, 1)
            self.assertEqual([row["location"] for row in result["stages"]], ["a", "b"])
            with self.assertRaises(Unverified):
                decide(session, 1)
            one = session.preview()
            with self.assertRaises(Unverified):
                decide(session, one["stage"], "CONFIRM CLEANUP ")
            with self.assertRaises(Unverified):
                decide(session, True)
            self.assertEqual(host.writes, [])
            result = decide(session, one["stage"])
            self.assertEqual(result["freeSpaceDelta"]["bytes"], 512)
            self.assertTrue(result["refreshRequired"])
            with self.assertRaises(Unverified):
                session.preview()
            session.request({"op": "audit"})
            two = session.preview()
            with self.assertRaises(Unverified):
                decide(session, one["stage"])
            self.assertEqual(decide(session, two["stage"], "SKIP")["status"], "skipped")
            self.assertEqual(host.writes, [first.key])

    def test_stage_delta_excludes_preview_wait_and_last_preflight(self):
        host = FixtureHost([fixture_row("a")])
        session = cleanup.Conversation(host)
        with probe_paths(), patch.object(host, "before", side_effect=lambda target: setattr(host, "free", 6000)):
            choose(session, 1)
            shown = session.preview()
            self.assertEqual(shown["capacity"]["available"]["bytes"], 1000)
            host.free = 3000
            result = decide(session, shown["stage"])
            self.assertEqual(result["freeSpaceDelta"]["bytes"], 512)

    def test_cancel_and_stale_ownership_or_activity_preserve_queue_targets(self):
        for blocker, answer in (("", "CANCEL"), ("plan-owned", "CONFIRM CLEANUP"), ("busy", "CONFIRM CLEANUP")):
            with self.subTest(blocker=blocker), probe_paths():
                first, second = fixture_row("a"), fixture_row("b")
                host = FixtureHost([first, second])
                session = cleanup.Conversation(host)
                choose(session, 1, 2)
                current = session.preview()
                host.rows[0] = replace(first, blocker=blocker)
                result = decide(session, current["stage"], answer)
                self.assertIn(result["status"], ("cancelled", "blocked"))
                self.assertEqual(result["remaining"], 0)
                self.assertEqual(host.writes, [])

    def test_dependencies_must_be_selected_and_then_absent(self):
        device = fixture_row("device", 2)
        runtime = fixture_row("runtime", 3, dependencies=(device.key,))
        host = FixtureHost([runtime, device])
        session = cleanup.Conversation(host)
        with probe_paths():
            with self.assertRaises(Unverified):
                choose(session, 2)
            session.select([1, 2])
            decide(session, session.preview()["stage"], "SKIP")
            self.assertEqual(session.preview()["status"], "blocked")
            self.assertEqual(host.writes, [])
            choose(session, 1, 2)
            decide(session, session.preview()["stage"])
            host.rows[0] = replace(runtime, dependencies=())
            session.audit()
            self.assertEqual(decide(session, session.preview()["stage"])["status"], "removed")

    def test_partial_failure_pauses_before_second_stage(self):
        first, second = fixture_row("a"), fixture_row("b")
        host = FixtureHost([first, second])
        host.fail = "provider returned a partial failure"
        session = cleanup.Conversation(host)
        with probe_paths():
            choose(session, 1, 2)
            result = decide(session, session.preview()["stage"])
            self.assertEqual(result["status"], "failed")
            self.assertEqual(result["postState"], {"targetState": "present", "neighborsPreserved": True})
            self.assertTrue(result["paused"])
            self.assertEqual(result["remaining"], 0)
            self.assertEqual(session.preview()["status"], "finished")
            with self.assertRaises(Unverified):
                session.select([1])
            self.assertEqual(host.writes, [first.key])

    def test_missing_baseline_and_unavailable_inventory(self):
        host = FixtureHost([fixture_row("a")])
        session = cleanup.Conversation(host)
        with patch.object(host, "capacity", return_value=None):
            self.assertIsNone(session.audit()["capacity"])
            session.select([1])
            self.assertEqual(session.preview()["status"], "blocked")
        self.assertEqual(host.writes, [])
        host.rows = []
        self.assertEqual(session.audit()["recommendation"], [])


class FilesTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="MyUse-cleanup-storage-")
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name).resolve()
        self.target = self.root / "build"
        self.target.mkdir()
        self.sibling = self.root / "source.txt"
        self.sibling.write_text("preserve")
        (self.target / "app").mkdir()
        (self.target / "app" / "artifact").write_text("build output")
        (self.target / "external-link").symlink_to(self.sibling)

    def row(self):
        return Target(("files", "fixture", self.target), "generated", "build", 0,
                      chain(self.target), "remove", "rebuild", (self.target,))

    def test_protected_file_added_after_selection_blocks_preview(self):
        host = FixtureHost([self.row()], native=True)
        session = cleanup.Conversation(host)
        with probe_paths():
            choose(session, 1)
            protected = self.target / ".env"
            protected.write_text("fixture")
            result = session.preview()
        self.assertEqual(result["status"], "blocked")
        self.assertIn("protected metadata", result["reason"])
        self.assertNotIn(protected.name, result["reason"])
        self.assertNotIn("stage", result)
        self.assertFalse(host.writes)
        self.assertTrue(protected.exists())

    def test_project_local_playwright_is_measured_and_requires_reinstall(self):
        modules = self.root / "node_modules"
        flat = modules / "playwright-core/.local-browsers"
        virtual = modules / ".pnpm/playwright-core@1.2.3/node_modules/playwright-core/.local-browsers"
        nested = modules / "some-tool/node_modules/playwright-core/.local-browsers"
        for path in (flat, virtual, nested):
            path.mkdir(parents=True)
        (modules / ".modules.yaml").touch()
        (self.root / "package.json").write_text('{"devDependencies":{"playwright":"1.2.3"}}')
        with (patch.object(files, "project_roots", return_value=[self.root]),
              patch.object(files, "config", side_effect=lambda root, name: name in ("package.json", "pnpm-lock.yaml")),
              patch.object(files, "generated", return_value=True),
              patch.object(files, "active", return_value=False),
              patch.dict(os.environ, {"PLAYWRIGHT_BROWSERS_PATH": ""})):
            rows = list(files.project_targets(self.root, set(), ()))
        reports = [row for row in rows if row.area == "Project-local Playwright browsers"]
        self.assertEqual({row.paths[0] for row in reports}, {flat, virtual, nested})
        self.assertTrue(all(row.blocker for row in reports))
        candidate = next(row for row in rows if row.area == "Project dependencies")
        self.assertIn("PLAYWRIGHT_BROWSERS_PATH=0", candidate.impact)

    def test_binary_deriveddata_plist_preserves_provenance(self):
        (self.target / "Build/Products").mkdir(parents=True)
        (self.target / "info.plist").write_bytes(
            plistlib.dumps({"WorkspacePath": "/fixture/Test.xcworkspace"}, fmt=plistlib.FMT_BINARY)
        )
        self.assertTrue(files.derived_data(self.target))

    @unittest.skipUnless(sys.platform == "darwin", "Darwin descriptor rename")
    def test_filesystem_consumer_started_during_sample_blocks_isolation(self):
        derived = self.root / "Library/Developer/Xcode/DerivedData/fixture"
        (derived / "Build/Products").mkdir(parents=True)
        (derived / "info.plist").write_bytes(plistlib.dumps({"WorkspacePath": "/fixture/Test.xcworkspace"}))
        busy = False

        def sample():
            nonlocal busy
            busy = True

        with (patch.object(files, "active", side_effect=lambda pattern: busy and bool(pattern.search("xcodebuild"))),
              patch.object(files, "open_paths", return_value=()),
              patch.object(files, "mounts", return_value=set()),
              patch.object(files, "tool_path", return_value=None),
              patch.object(files, "project_targets", return_value=()),
              patch.object(files, "downloads", return_value=()),
              patch.object(files.os, "mkdir") as mkdir):
            row = next(row for row in files.inventory(self.root, self.root, set(), ()) if row.paths == (derived,))
            self.assertFalse(row.blocker)
            with self.assertRaises(Unverified):
                files.remove(row, before_mutation=sample)
            mkdir.assert_not_called()

    def test_allocated_sparse_file_and_deduplicated_hardlinks(self):
        file = self.target / "sparse"
        with file.open("wb") as stream:
            stream.seek(32 * 1024 * 1024)
            stream.write(b"x")
        os.link(file, self.target / "second-link")
        self.assertLess(file.stat().st_blocks * 512, file.stat().st_size)
        size, state = Sizes().measure(self.target)
        self.assertEqual(state, "measured")
        self.assertEqual(size, sum(p.lstat().st_blocks * 512 for p in (
            self.target, self.target / "app", self.target / "app" / "artifact",
            self.target / "external-link", file
        )))
        estimate, state = Sizes().measure(self.target, exclusive=True)
        self.assertEqual(state, "measured")
        self.assertEqual(size - estimate, file.stat().st_blocks * 512)
        self.assertEqual(Sizes(seconds=0).measure(self.target)[1], "partial")

    @unittest.skipUnless(sys.platform == "darwin", "Darwin descriptor rename")
    def test_stage_baseline_follows_actual_subtree_preflight(self):
        host = FixtureHost([self.row()], native=True)
        session = cleanup.Conversation(host)
        choose(session, 1)
        stage = session.preview()
        host.free = 3000
        original = files.walk

        def walk(*args, remove):
            if not remove:
                host.free = 6000
            return original(*args, remove=remove)

        with patch.object(files, "walk", side_effect=walk):
            result = decide(session, stage["stage"])
        self.assertEqual(result["status"], "removed")
        self.assertEqual(result["freeSpaceDelta"]["bytes"], 512)

    @unittest.skipUnless(sys.platform == "darwin", "Darwin descriptor rename")
    def test_real_filesystem_stage_capacity_links_and_sibling(self):
        host = FixtureHost([self.row()], native=True)
        host.capacity = cleanup.capacity
        session = cleanup.Conversation(host)
        choose(session, 1)
        stage = session.preview()
        self.assertEqual(stage["status"], "preview")
        result = decide(session, stage["stage"])
        self.assertEqual(result["status"], "removed")
        self.assertIsNotNone(result["freeSpaceDelta"]["bytes"])
        self.assertEqual(self.sibling.read_text(), "preserve")
        self.assertFalse(self.target.exists())
        self.assertEqual(list(self.root.iterdir()), [self.sibling])

    @unittest.skipUnless(sys.platform == "darwin", "Darwin descriptor rename")
    def test_atomic_move_compares_identity_and_restores_substitution(self):
        row = self.row()
        original_rename = files.rename_exclusive
        parent = self.root
        source = self.target
        def substitute(from_fd, name, to_fd, destination):
            if name == "build":
                source.rename(parent / "original")
                source.mkdir()
                (source / "replacement.txt").write_text("preserve replacement")
            return original_rename(from_fd, name, to_fd, destination)
        with patch.object(files, "rename_exclusive", side_effect=substitute):
            with self.assertRaisesRegex(Unverified, "substituted"):
                files.remove(row)
        self.assertEqual((source / "replacement.txt").read_text(), "preserve replacement")
        self.assertTrue((parent / "original" / "app" / "artifact").exists())
        self.assertFalse(list(parent.glob(".cleanup-storage-*")))

    @unittest.skipUnless(sys.platform == "darwin", "Darwin descriptor rename")
    def test_stale_preview_link_substitution_and_partial_restoration(self):
        row = self.row()
        host = FixtureHost([row], native=True)
        session = cleanup.Conversation(host)
        choose(session, 1)
        stage = session.preview()
        saved = self.root / "original"
        self.target.rename(saved)
        self.target.symlink_to(saved)
        host.rows[0] = replace(row, observation=())
        self.assertEqual(decide(session, stage["stage"])["status"], "blocked")
        self.assertTrue((saved / "app" / "artifact").exists())
        self.target.unlink()
        saved.rename(self.target)
        original_walk = files.walk
        def fail_after_one(descriptor, device, *, remove):
            if remove:
                os.unlink("external-link", dir_fd=descriptor)
                raise PermissionError("fixture partial failure")
            return original_walk(descriptor, device, remove=False)
        with patch.object(files, "walk", side_effect=fail_after_one):
            with self.assertRaises(PermissionError):
                files.remove(row)
        self.assertTrue((self.target / "app" / "artifact").exists())
        self.assertTrue(self.sibling.exists())

    def test_head_and_index_protect_a_case_aliased_ignored_path(self):
        repo = self.root / "repo"
        repo.mkdir()
        command("git", "-C", repo, "init", "-q")
        source = repo / "Build"
        source.mkdir()
        (source / "source.txt").write_text("committed")
        command("git", "-C", repo, "add", "Build/source.txt")
        command("git", "-C", repo, "-c", "user.name=Fixture", "-c",
                "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null",
                "-c", "commit.gpgsign=false", "commit", "-qm", "fixture")
        self.assertTrue(files.committed_or_tracked(repo, Path("build")))
        command("git", "-C", repo, "rm", "--cached", "Build/source.txt")
        (repo / ".gitignore").write_text("Build/\n")
        self.assertTrue(files.git_protected(repo / "build"))
        self.assertFalse(files.generated(repo, "Build"))
        self.assertEqual((source / "source.txt").read_text(), "committed")
        tree = command("git", "-C", repo, "write-tree").decode().strip()
        replacement = command("git", "-C", repo, "-c", "user.name=Fixture",
                              "-c", "user.email=fixture@example.invalid", "commit-tree",
                              tree, "-m", "replacement").decode().strip()
        # The hook disables replacement refs. Enable them only for the fixture's control probe.
        replacement_env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        replacement_git = ("git", "-C", repo, "-c", "core.useReplaceRefs=true")
        command(*replacement_git, "replace", "HEAD", replacement, env=replacement_env)
        self.assertEqual(command(*replacement_git, "ls-tree", "-r", "HEAD", env=replacement_env), b"")
        self.assertTrue(files.git_protected(repo / "build"))

    def test_generated_directory_can_be_committed_by_an_enclosing_repository(self):
        repo = self.root / "outer"
        inner = repo / "nested"
        data = inner / "build"
        data.mkdir(parents=True)
        source = data / "source.txt"
        source.write_text("outer repository source")
        command("git", "-C", repo, "init", "-q")
        command("git", "-C", repo, "add", "nested/build/source.txt")
        commit = ("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                  "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture")
        command("git", "-C", repo, *commit)
        command("git", "-C", inner, "init", "-q")
        (inner / ".gitignore").write_text("build/\n")
        command("git", "-C", inner, "add", ".gitignore")
        command("git", "-C", inner, *commit)
        self.assertTrue(files.generated(inner, "build"))
        self.assertTrue(files.git_protected(data))
        self.assertEqual(source.read_text(), "outer repository source")

    def test_traversal_and_protected_metadata_refused(self):
        with self.assertRaises(Unverified):
            chain(self.root / ".." / self.root.name / "build")
        if sys.platform == "darwin":
            (self.target / ".env").write_text("fixture")
            with self.assertRaisesRegex(Unverified, "protected"):
                files.remove(self.row())
            self.assertEqual((self.target / ".env").read_text(), "fixture")


class ProviderTests(unittest.TestCase):
    def test_runtime_scope_requires_exact_dry_run_and_absent_dependencies(self):
        uuid = "12345678-1234-1234-1234-123456789ABC"
        with patch.object(devices, "sim", return_value=f"Would delete P: {uuid} iOS (1 - A) (Ready)\n".encode()):
            self.assertTrue(devices.runtime_dry_run(uuid))
        with patch.object(devices, "sim", return_value=f"Would delete P: {uuid} iOS (1 - A) (Ready)\nAnd another".encode()):
            self.assertFalse(devices.runtime_dry_run(uuid))
        row = Target(("ios-runtime", uuid), "iOS runtime", uuid, 3, (), "", "",
                     dependencies=(("ios-device", "fixture"),))
        with patch.object(devices, "sim") as native:
            with self.assertRaises(Unverified):
                devices.apply(row, home=Path("/fixture"), reserved=lambda: [])
            native.assert_not_called()

    def test_ios_canonical_ownership_marker_and_global_runtime_block(self):
        udid = "A2345678-1234-1234-1234-123456789ABC"
        image_id = "D2345678-1234-1234-1234-123456789ABC"
        kind = "com.apple.CoreSimulator.SimRuntime.iOS-1-0"
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            device_set = home / "Library/Developer/CoreSimulator/Devices"
            data = device_set / udid / "data"
            data.mkdir(parents=True)
            (data.parent / "device.plist").write_text("fixture")
            (data / ".task-resources-owner.json").write_text("{}")
            native = {udid: (kind, {"dataPath": str(data), "state": "Shutdown"})}
            image = {image_id: {"identifier": image_id, "runtimeIdentifier": kind, "deletable": True}}
            with (patch.object(devices, "ios_devices", return_value=native),
                  patch.object(devices, "simulator_tool", return_value=("fixture",)),
                  patch.object(devices, "ios_activity", return_value=False),
                  patch.object(devices, "runtime_dry_run", return_value=True),
                  patch.object(devices, "sim", return_value=json.dumps(image).encode())):
                real_device, runtime = devices.ios_inventory(home, None, [], set(), ())
            self.assertIn("reserved to a plan", real_device.blocker)
            self.assertIn("complete runtime dependency scope", runtime.blocker)
            self.assertTrue(runtime.details["exactDryRun"])

    def test_ios_dispatch_refuses_changed_permissions_type_or_activity(self):
        udid = "A2345678-1234-1234-1234-123456789ABC"
        runtime = "com.apple.CoreSimulator.SimRuntime.iOS-1-0"
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            device_set = home / "Devices"
            data = device_set / udid
            (data / "data").mkdir(parents=True)
            (data / "device.plist").write_text("fixture")
            native = {"dataPath": str(data / "data"), "state": "Shutdown", "deviceTypeIdentifier": "approved"}
            tool = ("simctl",)
            observed = (tool, chain(data), chain(data / "device.plist", regular=True), runtime, "approved")
            target = Target(("ios-device", device_set, udid), "iOS simulator", udid, 2,
                            observed, "delete", "restore", (data,))
            for change in ("permissions", "type", "open"):
                with self.subTest(change=change):
                    device_set.chmod(0o700)
                    native["deviceTypeIdentifier"] = "approved"
                    sampled = False
                    opened = ()
                    def sample():
                        nonlocal sampled
                        sampled = True
                        if change == "permissions":
                            device_set.chmod(0o770)
                        elif change == "type":
                            native["deviceTypeIdentifier"] = "changed"
                    def list_devices(_):
                        nonlocal opened
                        if sampled and change == "open":
                            opened = (data / "data/guest.db",)
                        return {udid: (runtime, native)}
                    with (patch.object(devices, "ios_devices", side_effect=list_devices),
                          patch.object(devices, "simulator_tool", return_value=tool),
                          patch.object(devices, "mounts", return_value=set()),
                          patch.object(devices, "open_paths", side_effect=lambda: opened),
                          patch.object(devices, "ios_activity", return_value=False),
                          patch.object(devices, "sim") as delete):
                        with self.assertRaises(Unverified):
                            devices.apply(target, home=home, reserved=lambda: [], before_mutation=sample)
                        delete.assert_not_called()

    def test_ios_activity_distinguishes_private_and_default_sets(self):
        default = Path("/fixture/default")
        private = Path("/fixture/private")
        udid = "A2345678-1234-1234-1234-123456789ABC"
        def command(*args, **_kwargs):
            if "pid=,comm=" in args:
                return b"123 /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild"
            return b"xcodebuild test -destination platform=iOS Simulator"
        with patch.object(devices, "command", side_effect=command):
            self.assertTrue(devices.ios_activity(default, default, udid))
            self.assertFalse(devices.ios_activity(private, default, udid))

    def test_android_unverified_registration_alias_blocks_native_device(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            home, sdk, avd = root / "home", root / "sdk", root / "avd"
            data = avd / "original.avd"
            data.mkdir(parents=True)
            sdk.mkdir()
            original, alias = avd / "original.ini", avd / "alias.ini"
            for ini in (original, alias):
                ini.write_text(f"path={data}\n")
            package = "system-images;android-35;google_apis;arm64-v8a"
            (data / "config.ini").write_text("image.sysdir.1=" + package.replace(";", "/") + "\n")
            token = (chain(avd), chain(original, regular=True), "", chain(data), "")
            view = {"original": (data, original, package, token, True), "alias": None}
            with (patch.object(devices, "android_roots", return_value=(sdk, avd, {avd})),
                  patch.object(devices, "sdk_tools", return_value=(sdk, ())),
                  patch.object(devices, "android_busy", return_value=False),
                  patch.object(devices, "avds", return_value=view),
                  patch.object(devices, "images", return_value={})):
                rows = devices.android_inventory(home, [], set(), ())
            original_row = next(row for row in rows if row.key[0] == "android-device")
            self.assertIn("aliases", original_row.blocker)

    def test_android_external_absolute_image_and_normalized_backing_alias(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp).resolve()
            isolated = base / "isolated"
            sdk, private, external = isolated / "sdk", isolated / "avd", base / "external"
            data, outside = private / "selected.avd", external / "outside.avd"
            package = sdk / "system-images/android-35/google_apis/arm64-v8a"
            for path in (data, outside, package):
                path.mkdir(parents=True)
            for root, name, directory in ((private, "selected", data), (external, "outside", outside)):
                (root / f"{name}.ini").write_text(f"path={directory}\n")
                (directory / "config.ini").write_text(f"image.sysdir.1={package}\n")
            (external / "alias.ini").write_text(
                f"path={external / 'missing.avd'}\npath.rel=isolated/avd/selected.avd/../selected.avd\n"
            )
            (outside / "config.ini").write_text(
                f"image.sysdir.1={package}\nsdcard.path={base / 'personal-sdcard.img'}\n"
            )
            name = "system-images;android-35;google_apis;arm64-v8a"
            def native(*args, **kwargs):
                env = kwargs["env"]
                return b"selected\n" if env["ANDROID_AVD_HOME"] == str(private) else b"outside\n"
            with (patch.object(devices, "android_roots", return_value=(sdk, private, {private, external})),
                  patch.object(devices, "sdk_tools", return_value=(sdk, ())),
                  patch.object(devices, "isolated_android_scope", return_value=(isolated, chain(isolated))),
                  patch.object(devices, "isolated_avd_roots", return_value={private}),
                  patch.object(devices, "command", side_effect=native),
                  patch.object(devices, "android_busy", return_value=False),
                  patch.object(devices, "images", return_value={name: (package, chain(package))})):
                rows = devices.android_inventory(base, [], set(), ())
            selected = next(row for row in rows if row.key == ("android-device", sdk, private, "selected"))
            image = next(row for row in rows if row.key == ("android-image", sdk, name))
            self.assertIn("aliases", selected.blocker)
            self.assertIn(("android-device", sdk, external, "outside"), image.dependencies)
            self.assertTrue(any(row.key == ("android-unverified", external, "outside") for row in rows))

    def test_sdk_relative_dependency_in_other_home_prevents_uninstall(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp).resolve()
            private = base / "private"
            sdk, primary, external = private / "sdk", private / "avd", base / "external"
            package = "system-images;android-35;google_apis;arm64-v8a"
            image = sdk / package.replace(";", "/")
            data = external / "dependent.avd"
            for path in (primary, data, image):
                path.mkdir(parents=True)
            (external / "dependent.ini").write_text(f"path={data}\n")
            (data / "config.ini").write_text(f"image.sysdir.1={package.replace(';', '/')}\n")
            with (patch.object(devices, "android_roots", return_value=(sdk, primary, {primary, external})),
                  patch.object(devices, "sdk_tools", return_value=(sdk, ())),
                  patch.object(devices, "isolated_android_scope", return_value=(private, chain(private))),
                  patch.object(devices, "isolated_avd_roots", return_value={primary}),
                  patch.object(devices, "command", side_effect=lambda *args, **kw: (
                      b"dependent\n" if kw["env"]["ANDROID_AVD_HOME"] == str(external) else b""
                  )) as native,
                  patch.object(devices, "android_busy", return_value=False),
                  patch.object(devices, "images", return_value={package: (image, chain(image))})):
                key = ("android-device", sdk, external, "dependent")
                rows = devices.android_inventory(base, [], set(), ())
                target = next(row for row in rows if row.key[0] == "android-image")
                self.assertEqual(target.dependencies, (key,))
                self.assertIn(key, {row.key for row in cleanup.eligible(rows)})
                # A nonremovable external registration can also reference the
                # selected image through its secondary SDK-relative search path.
                (data / "config.ini").write_text(
                    "image.sysdir.1=system-images/android-34/google_apis/arm64-v8a\n"
                    f"image.sysdir.2={package.replace(';', '/')}\nsdcard.path={base / 'separate.img'}\n"
                )
                rows = devices.android_inventory(base, [], set(), ())
                target = next(row for row in rows if row.key[0] == "android-image")
                self.assertEqual(target.dependencies, (key,))
                self.assertNotIn(target, cleanup.eligible(rows))
                with self.assertRaises(Unverified):
                    devices.apply(target, home=base, reserved=lambda: [])
                self.assertFalse(any("--uninstall" in call.args for call in native.call_args_list))

    def test_sdk_search_locations_match_case_alias_and_containing_package(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp).resolve()
            sdk, avd = base / "caf\u00e9-sdk", base / "avd"
            image = sdk / "system-images/android-35/google_apis/arm64-v8a"
            data = avd / "dependent.avd"
            data.mkdir(parents=True)
            (image / "search").mkdir(parents=True)
            (avd / "dependent.ini").write_text(f"path={data}\n")
            expected = "system-images;android-35;google_apis;arm64-v8a"
            locations = [image / "search"]
            alias = sdk / "System-Images/android-35/google_apis/arm64-v8a"
            if alias.is_dir():
                locations.append(alias)
            unicode_alias = base / "cafe\u0301-sdk" / image.relative_to(sdk)
            if unicode_alias.is_dir():
                self.assertTrue(unicode_alias.samefile(image))
                locations.append(unicode_alias)
            for path in locations:
                with self.subTest(location=path):
                    (data / "config.ini").write_text(f"image.sysdir.1={path}\n")
                    _, dependencies, _, incomplete = devices.registration_evidence(sdk, {avd}, {base})
                    self.assertFalse(incomplete)
                    self.assertEqual(dependencies.get(expected), {("android-device", sdk, avd, "dependent")})

    def test_android_preference_profiles_enter_effective_and_known_roots(self):
        home = Path("/fixture/home")
        for setting in ("ANDROID_PREFS_ROOT", "XDG_CONFIG_HOME"):
            with self.subTest(setting=setting), tempfile.TemporaryDirectory() as temp:
                profile = Path(temp).resolve()
                expected = profile / ".android/avd"
                expected.mkdir(parents=True)
                with patch.dict(os.environ, {setting: str(profile)}, clear=True):
                    _, primary, roots = devices.android_roots(home)
                self.assertEqual(primary, expected)
                self.assertIn(expected, roots)
                self.assertIn(home / ".android/avd", roots)

    def test_android_replacement_during_final_inventory_blocks_dispatch(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp).resolve()
            sdk, avd = base / "sdk", base / "avd"
            data = avd / "selected.avd"
            sdk.mkdir()
            data.mkdir(parents=True)
            (avd / "selected.ini").write_text(f"path={data}\n")
            config = "image.sysdir.1=system-images/android-35/google_apis/arm64-v8a\n"
            (data / "config.ini").write_text(config)
            dispatches = []
            def native(*args, **kwargs):
                if args[1:] == ("list", "avd", "-c"):
                    return b"selected\n"
                dispatches.append(args)
                return b""
            after_sample = False
            def sample():
                nonlocal after_sample
                after_sample = True
            def check_directory(*args):
                if after_sample:
                    data.rename(base / "original.avd")
                    data.mkdir()
                    (data / "config.ini").write_text(config)
                return True
            with (patch.object(devices, "android_roots", return_value=(sdk, avd, {avd})),
                  patch.object(devices, "sdk_tools", return_value=(sdk, ())),
                  patch.object(devices, "isolated_android_scope", return_value=None),
                  patch.object(devices, "command", side_effect=native),
                  patch.object(devices, "android_busy", return_value=False),
                  patch.object(devices, "open_paths", return_value=()),
                  patch.object(devices, "mounts", return_value=set()),
                  patch.object(devices, "directory_quiet", side_effect=check_directory)):
                target, = devices.android_inventory(base, [], set(), ())
                self.assertFalse(target.blocker)
                with self.assertRaises(Unverified):
                    devices.apply(target, home=base, reserved=lambda: [], before_mutation=sample)
            self.assertFalse(dispatches)

    def test_android_open_use_or_tool_change_during_native_list_blocks_dispatch(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp).resolve()
            sdk, avd = base / "sdk", base / "avd"
            data = avd / "selected.avd"
            sdk.mkdir()
            data.mkdir(parents=True)
            (avd / "selected.ini").write_text(f"path={data}\n")
            (data / "config.ini").write_text("image.sysdir.1=system-images/android-35/google_apis/arm64-v8a\n")
            for change in ("open", "tools"):
                with self.subTest(change=change):
                    dispatches = []
                    opened = ()
                    sampled = False
                    tool_stamp = ("approved",)
                    scans = 0
                    scan_registrations = devices.registration_evidence
                    def sample():
                        nonlocal sampled
                        sampled = True
                    def native(*args, **kwargs):
                        nonlocal opened
                        if args[1:] == ("list", "avd", "-c"):
                            if sampled and change == "open":
                                opened = (data / "guest.db",)
                            return b"selected\n"
                        dispatches.append(args)
                        return b""
                    def registrations(*args):
                        nonlocal tool_stamp, scans
                        scans += 1
                        evidence = scan_registrations(*args)
                        # The fourth scan is inside the final dispatch guard,
                        # after SDK tools were checked in the native inventory.
                        if sampled and change == "tools" and scans == 4:
                            tool_stamp = ("replacement",)
                        return evidence
                    with (patch.object(devices, "android_roots", return_value=(sdk, avd, {avd})),
                          patch.object(devices, "sdk_tools", side_effect=lambda _: (sdk, tool_stamp)),
                          patch.object(devices, "isolated_android_scope", return_value=None),
                          patch.object(devices, "command", side_effect=native),
                          patch.object(devices, "android_busy", return_value=False),
                          patch.object(devices, "open_paths", side_effect=lambda: opened),
                          patch.object(devices, "mounts", return_value=set())):
                        target, = devices.android_inventory(base, [], set(), ())
                        self.assertFalse(target.blocker)
                        scans = 1
                        with patch.object(devices, "registration_evidence", side_effect=registrations):
                            with self.assertRaises(Unverified):
                                devices.apply(target, home=base, reserved=lambda: [], before_mutation=sample)
                        self.assertEqual(scans, 4)
                    self.assertFalse(dispatches)

    def test_android_replacement_during_capacity_sample_prevents_native_delete(self):
        sdk, root = Path("/private/sdk"), Path("/private/avd")
        target = Target(("android-device", sdk, root, "fixture"), "Android virtual device",
                        "fixture", 2, ("original-sdk", "original-avd"), "delete", "restore")
        replacement = replace(target, observation=("original-sdk", "replacement-avd"))
        observed = [target]
        def sample():
            observed[0] = replacement
        with (patch.object(devices, "android_inventory", return_value=observed),
              patch.object(devices, "mounts", return_value=set()),
              patch.object(devices, "open_paths", return_value=()),
              patch.object(devices, "android_busy", return_value=False),
              patch.object(devices, "sdk_tools", return_value=(sdk, "original-sdk")),
              patch.object(devices, "command") as native):
            with self.assertRaisesRegex(Unverified, "scope"):
                devices.apply(target, home=Path("/home"), reserved=lambda: [], before_mutation=sample)
        native.assert_not_called()

    def test_truncated_plist_is_contained_in_both_probes_and_audit(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            derived = home / "Library/Developer/Xcode/DerivedData"
            broken, healthy = derived / "broken", derived / "healthy"
            for path in (broken, healthy):
                (path / "Build/Products").mkdir(parents=True)
            truncated = b'<?xml version="1.0"?><plist version="1.0"><dict><key>WorkspacePath</key>'
            (broken / "info.plist").write_bytes(truncated)
            (healthy / "info.plist").write_bytes(plistlib.dumps({"WorkspacePath": "fixture"}))
            host = cleanup.Host(home)
            host.home = home
            with (patch.object(cleanup, "mounts", return_value=set()),
                  patch.object(files, "open_paths", return_value=()),
                  patch.object(files, "tool_path", return_value=None),
                  patch.object(files, "active", return_value=False),
                  patch.object(devices, "reservations", return_value=[]),
                  patch.object(devices, "android_inventory", return_value=[]),
                  patch.object(devices, "ios_inventory", return_value=[]),
                  patch.object(cleanup.docker_inventory, "audit", return_value=([], {})),
                  patch("common.command", return_value=truncated)):
                audit = cleanup.Conversation(host).audit()
            self.assertIsNone(audit["capacity"])
            self.assertTrue(any(row["location"].endswith("/healthy") for row in audit["candidates"]))
            self.assertTrue(any(row["area"] == "Xcode DerivedData" and row["blocker"] for row in audit["reportOnly"]))

    def test_uv_wheel_cache_is_idle_without_other_consumers(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            uv = home / ".cache/uv"
            (uv / "wheels-v5").mkdir(parents=True)
            (uv / "CACHEDIR.TAG").touch()
            def inventory(processes):
                with (patch.dict(os.environ, {"XDG_CACHE_HOME": str(home / ".cache")}),
                      patch.object(files, "tool_path", side_effect=lambda args, home: uv if args[0] == "uv" else None),
                      patch.object(files, "command", return_value=processes)):
                    return next(row for row in files.downloads(home, set(), ()) if row.area == "uv wheel downloads")
            own = f"{os.getpid()} /usr/bin/python3\n".encode()
            self.assertFalse(inventory(own).blocker)
            self.assertTrue(inventory(own + b"999 /usr/bin/python3\n").blocker)

    def test_android_custom_home_falls_back_to_default_profile(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp).resolve()
            sdk = base / "sdk"
            default = base / "home/.android"
            custom = base / "private/alternate"
            data = default / "avd/selected.avd"
            other = custom / "alias.avd"
            for path in (data, other):
                path.mkdir(parents=True)
                (path / "config.ini").write_text("image.sysdir.1=system-images/android-35/google_apis/arm64-v8a\n")
            absolute = other
            registration = custom / "alias.ini"
            registration.write_text(f"path={absolute}\npath.rel=avd/selected.avd\n")
            aliases, _, ambiguous, incomplete = devices.registration_evidence(
                sdk, {custom, data.parent}, {default, custom.parent}
            )
            self.assertFalse(incomplete)
            self.assertEqual(aliases[chain(data)[-1]], {registration})
            self.assertEqual(ambiguous, {registration})
            registration.write_text(f"path={custom / 'gone.avd'}\npath.rel=avd/selected.avd\n")
            aliases, _, ambiguous, incomplete = devices.registration_evidence(
                sdk, {custom, data.parent}, {default, custom.parent}
            )
            self.assertFalse(incomplete)
            self.assertEqual(aliases[chain(data)[-1]], {registration})
            self.assertFalse(ambiguous)

    def test_provider_timeout_stops_child_process_group(self):
        with tempfile.TemporaryDirectory() as temp:
            pid_path = Path(temp) / "pid"
            script = (
                "import pathlib,subprocess,sys; "
                "p=subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(15)']); "
                "pathlib.Path(sys.argv[1]).write_text(str(p.pid)); p.wait()"
            )
            with self.assertRaisesRegex(Unverified, "timed out"):
                command(sys.executable, "-B", "-c", script, pid_path, timeout=1.5)
            pid = pid_path.read_text()
            status = command("/bin/ps", "-p", pid, "-o", "stat=", allowed=(0, 1)).strip()
            self.assertTrue(not status or status.startswith(b"Z"), "provider child still running")

    def test_docker_context_overrides_host_and_malformed_records_are_contained(self):
        import docker_inventory as docker
        with patch.dict(os.environ, {"DOCKER_CONTEXT": "selected", "DOCKER_HOST": "unix:///unused"}), \
                patch.object(docker, "command", return_value=b"ssh://selected") as native:
            self.assertEqual(docker.effective_endpoint(), "ssh://selected")
            self.assertIn("selected", native.call_args.args)
        with self.assertRaises(Unverified):
            docker.ndjson(b"[]")
        with self.assertRaises(Unverified):
            docker.size_bytes("9" * 350 + "GB")

    def test_shared_unproven_builder_has_no_mutation_and_no_description(self):
        import docker_inventory as docker
        with tempfile.TemporaryDirectory() as temp:
            def run(*args, **kwargs):
                self.assertEqual(kwargs["env"]["DOCKER_CONFIG"], str(Path(temp).resolve() / ".docker"))
                self.assertEqual(kwargs["env"]["BUILDX_CONFIG"], str(Path(temp).resolve() / ".docker/buildx"))
                if args[1] == "context":
                    return b"unix:///fixture"
                if "inspect" in args:
                    return b"Driver: docker\nEndpoint: default\nStatus: running\n"
                if "du" in args:
                    self.assertEqual(args[args.index("--builder") + 1], "default")
                    return b'{"ID":"record","Shared":true,"Mutable":false,"Reclaimable":true,"Size":"6GB","Description":"private"}\n'
                if "df" in args:
                    return b'{"Type":"Build Cache","Size":"6GB","Reclaimable":"6GB"}'
                raise AssertionError(args)
            with (patch.dict(os.environ, {"DOCKER_CONFIG": str(Path(temp).resolve() / ".docker"), "BUILDX_CONFIG": ""}),
                  patch.object(docker, "socket_path", return_value=Path("/fixture")),
                  patch.object(docker, "identity", return_value="engine"),
                  patch.object(docker, "local_builders", return_value=({"default": ("docker", True)}, 0)),
                  patch.object(docker, "effective_endpoint", return_value="unix:///fixture"),
                  patch.object(docker, "command", side_effect=run)):
                _, view = docker.audit(Path(temp))
            self.assertEqual(view["status"], "report only")
            self.assertEqual(view["builders"][0]["estimates"]["shared"]["GB"], 6)
            self.assertNotIn("Description", str(view))

    def test_named_local_builder_and_unverified_builder_reporting(self):
        import docker_inventory as docker
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            config, buildx = root / "docker", root / "buildx"
            (buildx / "instances").mkdir(parents=True)
            for name, endpoint in (("custom", "desktop-linux"), ("unknown", "remote-context")):
                (buildx / "instances" / name).write_text(json.dumps(
                    {"Name": name, "Driver": "docker-container", "Nodes": [{"Endpoint": endpoint}]}
                ))
            local = Path("/local.sock")
            context_calls = []
            def run(*args, **kwargs):
                self.assertEqual(kwargs["env"]["DOCKER_CONFIG"], str(config))
                self.assertEqual(kwargs["env"]["BUILDX_CONFIG"], str(buildx))
                if args[:3] == ("docker", "context", "inspect"):
                    context_calls.append(args[3])
                    return b"ssh://outside" if args[3] == "remote-context" else b"unix:///local.sock"
                if "inspect" in args:
                    self.assertNotIn("unknown", args)
                    if args[-1] == "custom":
                        return b"Driver: docker-container\nNodes:\nName: fixture\nEndpoint: desktop-linux\nStatus: running\n"
                    return b"Driver: docker\nEndpoint: default\nStatus: running\n"
                if "du" in args:
                    return b'{"ID":"one","Shared":false,"Mutable":false,"Reclaimable":true,"Size":"1MB"}'
                if "df" in args:
                    return b""
                raise AssertionError(args)
            def socket(endpoint):
                if endpoint != "unix:///local.sock":
                    raise Unverified("not local")
                return local
            with (patch.dict(os.environ, {"DOCKER_CONFIG": str(config), "BUILDX_CONFIG": str(buildx),
                                         "DOCKER_CONTEXT": "desktop-linux"}),
                  patch.object(docker, "identity", return_value="daemon"),
                  patch.object(docker, "socket_path", side_effect=socket),
                  patch.object(docker, "command", side_effect=run)):
                _, view = docker.audit(root)
            self.assertEqual(len(view["builders"]), 2)
            self.assertEqual(view["unverifiedBuilders"], 1)
            self.assertEqual(view["status"], "report only")
            self.assertIn("desktop-linux", context_calls)

    def test_absent_provider_still_returns_an_audit(self):
        with (patch.object(cleanup, "mounts", return_value=set()),
              patch.object(files, "open_paths", return_value=()),
              patch.object(files, "inventory", return_value=[fixture_row("local")]),
              patch.object(devices, "reservations", return_value=None),
              patch.object(devices, "ios_inventory", side_effect=Unverified("missing")),
              patch.object(devices, "android_inventory", side_effect=Unverified("missing")),
              patch.object(cleanup.docker_inventory, "audit", return_value=([], {"status": "unavailable"}))):
            rows, providers = cleanup.Host(Path("/fixture")).inventory(measure=True)
        self.assertEqual([row.key for row in rows], [("fixture", "local")])
        self.assertEqual(set(providers), {"iOS", "Android", "Docker", "taskOwnership"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
