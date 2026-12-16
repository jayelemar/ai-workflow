#!/usr/bin/env python3
"""Run one local cleanup-storage conversation over newline-delimited JSON."""

import argparse
import json
import os
import pwd
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent / "storage"))

import devices
import docker_inventory
import files
from common import Sizes, Unverified, capacity, mounts, present, units


class Host:
    def __init__(self, workspace, simulator_set=None):
        self.workspace = workspace
        self.home = Path(pwd.getpwuid(os.getuid()).pw_dir)
        self.simulator_set = simulator_set
        self.workflow = Path(__file__).resolve().parents[2]

    def capacity(self):
        return capacity()

    def inventory(self, *, measure):
        result = []
        diagnostics = {}
        safety = True
        try:
            mount_points = mounts()
        except (OSError, Unverified, UnicodeError):
            mount_points = set()
            safety = False
        try:
            opened = files.open_paths()
        except (OSError, Unverified, UnicodeError):
            opened = ()
            safety = False
        if not safety:
            diagnostics["host"] = "mount inventory or active-use observation unavailable"

        reserved = devices.reservations(self.workspace, self.workflow)
        if reserved is None:
            diagnostics["taskOwnership"] = "probe unavailable; verify pinned Node, workflow dependencies and task records"
        providers = (
            ("filesystem", lambda: files.inventory(self.workspace, self.home, mount_points, opened)),
            ("Android", lambda: devices.android_inventory(self.home, reserved, mount_points, opened)),
            ("iOS", lambda: devices.ios_inventory(self.home, self.simulator_set, reserved, mount_points, opened)),
        )
        for name, inventory in providers:
            try:
                result.extend(inventory())
            except (Unverified, OSError, ValueError, KeyError, TypeError):
                diagnostics[name] = "some or all observations are unavailable"
                # A failed provider walk cannot establish eligibility.
                for item in result:
                    if name != "filesystem" and item.area.startswith(name):
                        item.blocker = "provider inventory incomplete"
                    elif name == "filesystem" and item.key[0] == "files":
                        item.blocker = "filesystem inventory incomplete"

        if not safety:
            for item in result:
                item.blocker = item.blocker or diagnostics["host"]
        if measure:
            try:
                docker_disk, diagnostics["Docker"] = docker_inventory.audit(self.home)
                result.extend(docker_disk)
            except (Unverified, OSError, ValueError, KeyError, TypeError):
                diagnostics["Docker"] = {"status": "unavailable",
                                         "reason": "One or more Docker observations are unavailable."}
            sizes = Sizes(mount_points)
            recovery = Sizes(mount_points)
            for item in sorted(result, key=lambda row: row.tier):
                if item.key[0] == "files" and not item.blocker:
                    item.blocker = self.preview_blocker(item, mount_points)
                item.measure(sizes, recovery)
        return result, diagnostics

    def preview_blocker(self, target, mount_points):
        try:
            files.preflight(target, mount_points)
        except Unverified as error:
            return str(error)
        except (OSError, RecursionError):
            return "target subtree cannot be safely inspected"
        return ""

    def before(self, target):
        if target.key[0] == "files":
            return files.neighbors(target)
        return devices.snapshot(target)

    def mutate(self, target, *, before_mutation):
        if target.key[0] == "files":
            return files.remove(target, before_mutation=before_mutation)
        return devices.apply(target, home=self.home, before_mutation=before_mutation,
                             reserved=lambda: devices.reservations(self.workspace, self.workflow))

    def post_state(self, target, before):
        if target.key[0] == "files":
            return {"targetState": "absent" if all(not present(path) for path in target.paths) else "present",
                    "neighborsPreserved": files.verify_neighbors(before)}
        return devices.post_state(target, before)

    def absent(self, target):
        if target.paths and any(present(path) for path in target.paths):
            return False
        if target.key[0] == "files":
            return True
        return target.key[-1] not in devices.snapshot(target)


def eligible(rows):
    # Device ranks precede runtime/image ranks. Conditional rows can be queued
    # only when every current dependency is itself selectable.
    choice = set()
    result = []
    for row in sorted(rows, key=lambda item: (item.tier, -(item.recovery or item.provider_bytes or 0), item.area)):
        if row.blocker or any(key not in choice for key in row.dependencies):
            continue
        choice.add(row.key)
        result.append(row)
    return result


def changed(old, new):
    return (new is None or old.observation != new.observation
            or old.key != new.key or old.action != new.action or old.impact != new.impact)


class Conversation:
    def __init__(self, host):
        self.host = host
        self.rows = []
        self.choices = []
        self.queue = []
        self.current = None
        self.serial = 0
        self.finished = []
        self.started = False
        self.cancelled = False
        self.paused = False
        self.needs_refresh = False

    def audit(self):
        self.started = True
        self.needs_refresh = False
        baseline = self.host.capacity()
        self.rows, diagnostics = self.host.inventory(measure=True)
        self.choices = eligible(self.rows)
        options = []
        for number, row in enumerate(self.choices, 1):
            options.append({"number": number, **row.public(),
                            "requires": [i for i, item in enumerate(self.choices, 1) if item.key in row.dependencies]})
        reports = []
        for item in self.rows:
            if item not in self.choices:
                row = item.public()
                if item.dependencies and not item.blocker:
                    row["blocker"] = "dependent device cannot currently be selected"
                reports.append(row)
        first = [i for i, row in enumerate(self.choices, 1) if row.tier == 0]
        if first:
            reason = "Review idle rebuildable output first, ordered by recovery."
        elif self.choices:
            reason = "Review the highest-ranked stage if its download or data-loss cost fits your needs."
            first = [1]
        else:
            reason = "No candidate has sufficient current scope, ownership and idle-use evidence."
        return {
            "status": "audit", "capacity": baseline, "candidates": options,
            "recommendation": first, "reason": reason,
            "queued": [item.public(exact=True) for item in self.queue],
            "reportOnly": reports, "providers": diagnostics,
            "results": self.finished,
        }

    def select(self, numbers):
        if (self.queue or self.current or not self.started or self.needs_refresh
                or not isinstance(numbers, list) or not numbers):
            raise Unverified("selection requires a current audit and an empty queue")
        if (any(type(n) is not int or n < 1 or n > len(self.choices) for n in numbers)
                or len(set(numbers)) != len(numbers)):
            raise Unverified("select unique candidate numbers from the current audit")
        chosen = [self.choices[n - 1] for n in sorted(numbers)]
        selected = {row.key for row in chosen}
        paths = [path for row in chosen for path in row.paths]
        if any(path == previous or path in previous.parents or previous in path.parents
               for index, path in enumerate(paths) for previous in paths[:index]):
            raise Unverified("selected stages have overlapping target paths")
        if any(not selected.issuperset(row.dependencies) for row in chosen):
            raise Unverified("select all required device stages before selecting their runtime or image")
        self.queue = chosen
        self.paused = False
        return {"status": "selected", "stages": [row.public(exact=True) for row in chosen]}

    def fresh(self, key):
        rows, _ = self.host.inventory(measure=False)
        return next((item for item in rows if item.key == key), None)

    def preview(self):
        if self.current:
            raise Unverified("the displayed stage still needs a decision")
        if not self.queue:
            return {"status": "finished", "results": self.finished}
        if self.needs_refresh:
            raise Unverified("refresh the audit before requesting another preview")
        queued = self.queue.pop(0)
        target = self.fresh(queued.key)
        if changed(queued, target) or target.blocker or target.dependencies:
            return self.result("blocked", queued, "selected target changed, is busy, or has dependent devices")
        baseline = self.host.capacity()
        if baseline is None:
            return self.result("blocked", queued, "APFS capacity baseline unavailable")
        try:
            mount_points = mounts()
            if target.key[0] == "files":
                blocker = self.host.preview_blocker(target, mount_points)
                if blocker:
                    return self.result("blocked", queued, blocker)
            target.measure(Sizes(mount_points), Sizes(mount_points))
        except (Unverified, OSError):
            return self.result("blocked", queued, "target measurement unavailable")
        if target.paths and target.measurement != "measured":
            return self.result("blocked", queued, "target measurement incomplete")
        self.serial += 1
        self.current = (self.serial, target, baseline)
        return {"status": "preview", "stage": self.serial, **target.public(exact=True),
                "capacity": baseline, "decisions": ["CONFIRM CLEANUP", "SKIP", "CANCEL"]}

    def result(self, status, target, reason=None, baseline=None, post_state=None):
        if status in ("blocked", "failed", "already absent"):
            self.paused = True
            self.queue.clear()
        after = self.host.capacity() if baseline is not None else None
        delta = None
        if after and after["identity"] == baseline["identity"]:
            delta = units(after["available"]["bytes"] - baseline["available"]["bytes"])
        elif baseline is not None:
            reason = (reason + "; " if reason else "") + "APFS delta unavailable"
            self.paused = True
            self.queue.clear()
        result = {"status": status, "reason": reason, **target.public(exact=True),
                  "capacity": after, "freeSpaceDelta": delta, "postState": post_state}
        self.finished.append(result)
        self.needs_refresh = status == "removed" or not self.queue
        if not self.queue:
            self.choices.clear()
        return {**result, "paused": self.paused, "remaining": len(self.queue),
                "refreshRequired": self.needs_refresh}

    def decide(self, stage, answer):
        if not self.current or type(stage) is not int or stage != self.current[0]:
            raise Unverified("decision must reference the currently displayed stage")
        if answer not in ("CONFIRM CLEANUP", "SKIP", "CANCEL"):
            raise Unverified("decision must exactly match one displayed command")
        _, approved, baseline = self.current
        self.current = None
        if answer == "CANCEL":
            self.queue.clear()
            self.cancelled = True
            return self.result("cancelled", approved)
        if answer == "SKIP":
            return self.result("skipped", approved)
        try:
            current = self.fresh(approved.key)
            if changed(approved, current):
                if self.host.absent(approved):
                    return self.result("already absent", approved, "approved target no longer exists")
                return self.result("blocked", approved, "scope or identity changed after preview")
            if current.blocker or current.dependencies:
                return self.result("blocked", approved, "ownership, idle use or dependency evidence changed")
            before = self.host.before(current)
            # Recheck the full provider scope after taking the verification
            # snapshot, as close to the native operation as possible.
            current = self.fresh(approved.key)
            if changed(approved, current) or current.blocker or current.dependencies:
                return self.result("blocked", approved, "target changed before mutation")
        except (Unverified, OSError, ValueError, TypeError, KeyError):
            return self.result("blocked", approved, "fresh target evidence unavailable")
        latest = None

        def sample_capacity():
            nonlocal latest
            observed = self.host.capacity()
            if not observed or observed["identity"] != baseline["identity"]:
                raise Unverified("APFS container changed or is unavailable")
            latest = observed

        failure = None
        try:
            self.host.mutate(current, before_mutation=sample_capacity)
        except Unverified as error:
            failure = str(error)
        except (OSError, ValueError, TypeError, KeyError):
            failure = "mutation failed or may be partial"
        try:
            post_state = self.host.post_state(current, before)
        except (Unverified, OSError, ValueError, TypeError, KeyError):
            post_state = {"targetState": "unverified", "neighborsPreserved": None}
        if latest is None:
            return self.result("blocked", approved, failure or "apply did not establish an APFS baseline",
                               post_state=post_state)
        if failure or post_state["targetState"] != "absent" or not post_state["neighborsPreserved"]:
            return self.result("failed", approved, failure or "target absence or neighbor preservation unverified",
                               latest, post_state)
        return self.result("removed", approved, baseline=latest, post_state=post_state)

    def request(self, data):
        if not isinstance(data, dict) or not isinstance(data.get("op"), str):
            raise Unverified("expected a structured request")
        operation = data["op"]
        if operation == "report" and set(data) == {"op"}:
            return {"status": "report", "results": self.finished, "remaining": len(self.queue)}
        if self.cancelled:
            raise Unverified("invocation cancelled")
        if (operation == "audit" and set(data) == {"op"} and self.current is None
                and (not self.queue or self.needs_refresh)):
            return self.audit()
        if operation == "select" and set(data) == {"op", "numbers"}:
            return self.select(data["numbers"])
        if operation == "next" and set(data) == {"op"}:
            return self.preview()
        if operation == "decide" and set(data) == {"op", "stage", "answer"}:
            return self.decide(data["stage"], data["answer"])
        raise Unverified("unsupported request or pending stage")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--simulator-set", type=Path, help="inspect one explicit CoreSimulator set in addition to the default")
    args = parser.parse_args()
    if sys.platform != "darwin":
        parser.exit(1, "cleanup-storage requires macOS\n")
    workspace = Path(__file__).resolve().parents[3]
    conversation = Conversation(Host(workspace, args.simulator_set))
    for line in sys.stdin:
        try:
            if len(line) > 16384:
                raise Unverified("request is too large")
            result = conversation.request(json.loads(line))
        except Unverified as error:
            result = {"status": "rejected", "reason": str(error)}
        except (ValueError, TypeError, KeyError, OSError):
            result = {"status": "rejected", "reason": "invalid input or observation unavailable"}
        print(json.dumps(result, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    main()
