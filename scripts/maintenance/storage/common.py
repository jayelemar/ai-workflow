"""Shared read-only probes and storage observations."""

import os
import plistlib
import re
import signal
import stat
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from xml.parsers.expat import ExpatError


class Unverified(Exception):
    """A safe diagnostic for an unavailable observation or operation."""


def command(*args, env=None, cwd=None, timeout=20, allowed=(0,)):
    try:
        with subprocess.Popen(
            ("rtk", "proxy", *map(str, args)),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
            cwd=cwd,
            start_new_session=True,
        ) as process:
            try:
                output, _ = process.communicate(timeout=timeout)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.stdout.close()
                process.wait()
                raise Unverified("provider command timed out; post-state requires verification") from None
            if process.returncode not in allowed:
                raise Unverified("provider command failed")
            return output
    except OSError:
        raise Unverified("provider command unavailable") from None


def capacity():
    try:
        data = plistlib.loads(command("diskutil", "info", "-plist", "/System/Volumes/Data"))
        ref = data["APFSContainerReference"]
        if not re.fullmatch(r"disk[0-9]+", ref):
            raise ValueError()
        containers = plistlib.loads(command("diskutil", "apfs", "list", "-plist", ref))
        container, = [c for c in containers["Containers"] if c["ContainerReference"] == ref]
        total, free = container["CapacityCeiling"], container["CapacityFree"]
        identity = container["APFSContainerUUID"]
        if not isinstance(identity, str) or not 0 <= free <= total or total == 0:
            raise ValueError()
        return {
            "container": ref, "identity": identity,
            "total": units(total), "available": units(free), "used": units(total - free),
            "percentUsed": round(100 * (total - free) / total, 2),
        }
    except (Unverified, ValueError, TypeError, KeyError, plistlib.InvalidFileException, ExpatError):
        return None


def units(size):
    if size is None:
        return None
    return {"bytes": size, "GB": round(size / 10**9, 3), "GiB": round(size / 2**30, 3)}


def present(path):
    try:
        path.lstat()
        return True
    except FileNotFoundError:
        return False


def identity(st):
    return (st.st_dev, st.st_ino, getattr(st, "st_birthtime_ns", getattr(st, "st_birthtime", 0)))


def chain(path, regular=False):
    path = Path(path)
    if not path.is_absolute() or ".." in path.parts:
        raise Unverified("noncanonical path")
    result = []
    for part in (*reversed(path.parents), path):
        st = part.lstat()
        expected = stat.S_ISREG if regular and part == path else stat.S_ISDIR
        if not expected(st.st_mode):
            raise Unverified("unsafe path component")
        result.append(identity(st))
    return tuple(result)


def file_bytes(path, limit=262_144):
    expected = chain(path, regular=True)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        st = os.fstat(source.fileno())
        if identity(st) != expected[-1] or st.st_size > limit:
            raise Unverified("unsafe metadata")
        content = source.read(limit + 1)
    if len(content) > limit or chain(path, regular=True) != expected:
        raise Unverified("metadata changed")
    return content


def text_file(path, limit=262_144):
    return file_bytes(path, limit).decode("utf-8")


def mounts():
    result = set()
    for line in command("/sbin/mount").decode().splitlines():
        match = re.search(r" on (/.*) \([^)]*\)$", line)
        if not match:
            raise Unverified("mount inventory incomplete")
        result.add(Path(match[1]))
    if Path("/") not in result:
        raise Unverified("mount inventory incomplete")
    return result


class Sizes:
    """Count each allocated inode once per view and keep partial totals explicit."""

    def __init__(self, mount_points=(), seconds=35):
        self.mount_points = set(mount_points)
        self.deadline = time.monotonic() + seconds
        self.counted = set()

    def measure(self, path, *, exclusive=False):
        seen = set()
        try:
            root = path.lstat()
        except FileNotFoundError:
            return None, "absent"
        except OSError:
            return None, "inaccessible"
        size = 0
        partial = False
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW

        def visit(parent, name, location, depth):
            nonlocal size, partial
            if depth > 128 or time.monotonic() >= self.deadline:
                partial = True
                return
            try:
                st = os.stat(name, dir_fd=parent, follow_symlinks=False)
                if st.st_dev != root.st_dev or (location != path and location in self.mount_points):
                    partial = True
                    return
                token = identity(st)
                if token in seen:
                    return
                seen.add(token)
                directory = stat.S_ISDIR(st.st_mode)
                if not exclusive or (token not in self.counted and (directory or st.st_nlink == 1)):
                    size += 512 * st.st_blocks
                if directory:
                    descriptor = os.open(name, flags, dir_fd=parent)
                    try:
                        if identity(os.fstat(descriptor)) != token:
                            raise Unverified("directory changed")
                        with os.scandir(descriptor) as entries:
                            for entry in entries:
                                if time.monotonic() >= self.deadline:
                                    partial = True
                                    break
                                visit(descriptor, entry.name, location / entry.name, depth + 1)
                    finally:
                        os.close(descriptor)
            except (OSError, Unverified):
                partial = True

        try:
            ancestors = chain(path.parent)
            parent = os.open("/", flags)
            try:
                for name, expected in zip(path.parent.parts[1:], ancestors[1:]):
                    child = os.open(name, flags, dir_fd=parent)
                    os.close(parent)
                    parent = child
                    if identity(os.fstat(parent)) != expected:
                        raise Unverified("measurement ancestor changed")
                if identity(os.stat(path.name, dir_fd=parent, follow_symlinks=False)) != identity(root):
                    raise Unverified("measurement root changed")
                visit(parent, path.name, path, 0)
            finally:
                os.close(parent)
        except (OSError, Unverified):
            return None, "inaccessible"
        if exclusive:
            self.counted.update(seen)
        return size, "partial" if partial else "measured"


@dataclass
class Target:
    key: tuple
    area: str
    location: str
    tier: int
    observation: tuple
    action: str
    impact: str
    paths: tuple = ()
    blocker: str = ""
    provider_bytes: int = None
    dependencies: tuple = ()
    allocated: int = None
    recovery: int = None
    measurement: str = "unknown"
    scope: str = ""
    details: dict = None
    snapshots: Path = None
    consumer_pattern: re.Pattern = None

    def measure(self, sizes, recovery):
        if not self.paths:
            return
        samples = [sizes.measure(p) for p in self.paths]
        measured = [size for size, _ in samples if size is not None]
        self.allocated = sum(measured) if measured else None
        if self.snapshots is not None:
            snapshot_bytes, state = sizes.measure(self.snapshots)
            self.details = {**(self.details or {}), "snapshotAllocated": units(snapshot_bytes),
                            "snapshotMeasurement": state}
        statuses = {status for _, status in samples}
        self.measurement = statuses.pop() if len(statuses) == 1 else "partial"
        if self.measurement == "measured" and not self.blocker:
            estimates = [recovery.measure(p, exclusive=True) for p in self.paths]
            if all(state == "measured" for _, state in estimates):
                self.recovery = sum(amount for amount, _ in estimates)

    def public(self, *, exact=False):
        result = {
            "area": self.area, "allocated": units(self.allocated),
            "measurement": self.measurement, "estimatedRecovery": units(self.recovery),
            "providerEstimate": units(self.provider_bytes), "blocker": self.blocker or None,
        }
        if self.details:
            result.update(self.details)
        if exact or not self.blocker:
            result.update(location=self.location, scope=self.scope, action=self.action, impact=self.impact)
        return result
