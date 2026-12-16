"""Local Docker and BuildKit reporting. No cleanup commands are exposed."""

import json
import os
import re
import stat
from pathlib import Path

from common import Unverified, command, present, text_file, units
from files import report


ESTIMATE = re.compile(r"\d+(?:\.\d+)?\s*(?:B|kB|KB|MB|GB|TB|PB)(?: \(\d+%\))?")


def socket_path(endpoint):
    if not isinstance(endpoint, str) or not endpoint.startswith("unix:///") or re.search(r"[?#%\r\n]", endpoint):
        raise Unverified("Docker endpoint is not a local Unix socket")
    path = Path(endpoint.removeprefix("unix://"))
    if ".." in path.parts:
        raise Unverified("Docker socket scope is ambiguous")
    resolved = path.resolve(strict=True)
    if not stat.S_ISSOCK(resolved.stat().st_mode):
        raise Unverified("Docker endpoint is not a Unix socket")
    return resolved


def context_endpoint(context, env):
    if context and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", context):
        raise Unverified("Docker context name is ambiguous")
    arguments = (context,) if context else ()
    return command("docker", "context", "inspect", *arguments,
                   "--format", "{{.Endpoints.docker.Host}}", env=env).decode().strip()


def effective_endpoint(env=None):
    env = os.environ if env is None else env
    context = env.get("DOCKER_CONTEXT")
    if context or not env.get("DOCKER_HOST"):
        return context_endpoint(context, env)
    return env["DOCKER_HOST"]


def builder_socket(endpoint, env):
    if not isinstance(endpoint, str) or not endpoint:
        raise Unverified("Buildx endpoint missing")
    if "://" not in endpoint:
        endpoint = context_endpoint(endpoint, env)
    return socket_path(endpoint)


def identity(socket, env):
    server = command("docker", "--host", f"unix://{socket}", "info", "--format", "{{json .ID}}", env=env)
    value = json.loads(server)
    if not isinstance(value, str) or not value:
        raise Unverified("Docker daemon identity unavailable")
    return value


def ndjson(data):
    rows = [json.loads(line) for line in data.splitlines()]
    if any(not isinstance(row, dict) for row in rows):
        raise Unverified("Docker metadata has an unsupported shape")
    return rows


def size_bytes(value):
    factors = {"B": 1, "KB": 1000, "MB": 10**6, "GB": 10**9, "TB": 10**12, "PB": 10**15}
    if not isinstance(value, str):
        raise Unverified("BuildKit size is unknown")
    match = re.fullmatch(r"(\d{1,16}(?:\.\d{1,8})?)\s*(B|kB|KB|MB|GB|TB|PB)", value)
    if not match:
        raise Unverified("BuildKit size is unknown")
    size = int(float(match[1]) * factors[match[2].upper()])
    if size > 2**63 - 1:
        raise Unverified("BuildKit size is out of range")
    return size


def settings(home):
    desktop = home / "Library/Group Containers/group.com.docker"
    locations = set()
    for name in ("settings-store.json", "settings.json"):
        path = desktop / name
        try:
            if present(path):
                data = json.loads(text_file(path, limit=2_097_152))
                value = data.get("diskImageLocation") if isinstance(data, dict) else None
                if isinstance(value, str) and Path(value).is_absolute():
                    locations.add(Path(value))
        except (Unverified, ValueError, OSError, UnicodeError):
            pass
    locations.add(home / "Library/Containers/com.docker.docker/Data/vms/0/data")
    return [report("Docker Desktop virtual disk", disk, "overlaps provider estimates; UI review only")
            for path in locations for disk in (path, path / "Docker.raw", path / "Docker.qcow2")
            if disk.name in ("Docker.raw", "Docker.qcow2") and present(disk)]


def local_builders(socket, env):
    # Verify stored endpoints before asking Buildx to contact any builder.
    store = Path(env["BUILDX_CONFIG"]) / "instances"
    builders = {"default": ("docker", True)}
    unavailable = 0
    try:
        configs = sorted(store.iterdir()) if present(store) else []
    except OSError:
        # An unreadable store could shadow the implicit default builder.
        return {}, 1
    for config in configs:
        if config.name == "default":
            builders.pop("default", None)
        try:
            if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}", config.name):
                raise Unverified("Buildx builder name is ambiguous")
            entry = json.loads(text_file(config))
            nodes = entry["Nodes"]
            driver = entry["Driver"]
            if entry["Name"] != config.name or driver not in ("docker", "docker-container") or len(nodes) != 1:
                raise Unverified("Buildx configuration is unsupported")
            if builder_socket(nodes[0]["Endpoint"], env) != socket:
                raise Unverified("Buildx endpoint differs from the verified socket")
            builders[config.name] = (driver, False)
        except (OSError, ValueError, Unverified, KeyError, TypeError):
            unavailable += 1
    return builders, unavailable


def audit(home):
    try:
        disk = settings(home)
    except (OSError, Unverified):
        disk = []
    route = "Docker Desktop > Settings > Builders"
    try:
        docker_config = Path(os.environ.get("DOCKER_CONFIG") or Path.home() / ".docker").resolve()
        buildx_config = Path(os.environ.get("BUILDX_CONFIG") or docker_config / "buildx").resolve()
        endpoint_env = {**os.environ, "DOCKER_CONFIG": str(docker_config), "BUILDX_CONFIG": str(buildx_config)}
        socket = socket_path(effective_endpoint(endpoint_env))
        env = {k: v for k, v in endpoint_env.items()
               if k not in ("DOCKER_HOST", "DOCKER_CONTEXT", "BUILDX_BUILDER", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH")}
        daemon = identity(socket, env)
        base = ("docker", "--host", f"unix://{socket}")
        rows = ndjson(command(*base, "system", "df", "--format", "{{json .}}", env=env, timeout=40))
        provider = [
            {"area": row["Type"], "size": row["Size"], "reclaimable": row["Reclaimable"]}
            for row in rows if row["Type"] in ("Images", "Containers", "Local Volumes", "Build Cache")
            and ESTIMATE.fullmatch(row["Size"]) and ESTIMATE.fullmatch(row["Reclaimable"])
        ]
        builders = []
        seen = set()
        known, unavailable = local_builders(socket, env)
        for name, (driver, implicit) in known.items():
            try:
                inspect = command(*base, "buildx", "inspect", name, env=env).decode()
                endpoint, = re.findall(r"^Endpoint:\s*(\S+)$", inspect, re.M)
                if not (implicit and endpoint == "default") and builder_socket(endpoint, env) != socket:
                    raise Unverified("Buildx endpoint changed")
                reported_driver, = re.findall(r"^Driver:\s*(\S+)$", inspect, re.M)
                if reported_driver != driver or re.findall(r"^Status:\s*(\S+)$", inspect, re.M) != ["running"]:
                    raise Unverified("Buildx driver unavailable or changed")
                worker = next(iter(re.findall(r"^\s*org\.mobyproject\.buildkit\.worker\.containerd\.uuid:\s*(\S+)$",
                                              inspect, re.M)), None)
                if driver == "docker-container" and not worker:
                    node, = re.findall(r"^Nodes:\s*\nName:\s*(\S+)$", inspect, re.M)
                    worker = node
                key = (daemon, driver, "" if driver == "docker" else worker)
                if key in seen or not (worker or driver == "docker"):
                    continue
                cache = ndjson(command(*base, "buildx", "du", "--builder", name, "--format", "{{json .}}",
                                       env=env, timeout=30))
                categories = {"shared": 0, "inUseOrUnreclaimable": 0, "privateReclaimable": 0}
                ids = set()
                for record in cache:
                    rec_id = record["ID"]
                    states = [record[field] for field in ("Shared", "Mutable", "Reclaimable")]
                    if rec_id in ids or any(type(value) is not bool for value in states):
                        raise Unverified("BuildKit cache records ambiguous")
                    ids.add(rec_id)
                    shared, mutable, reclaimable = states
                    category = ("shared" if shared else "inUseOrUnreclaimable"
                                if mutable or not reclaimable else "privateReclaimable")
                    categories[category] += size_bytes(record["Size"])
                if socket_path(effective_endpoint(endpoint_env)) != socket or identity(socket, env) != daemon:
                    raise Unverified("Docker endpoint or daemon changed")
                seen.add(key)
                builders.append({"builder": len(builders) + 1, "estimates": {
                    label: units(size) for label, size in categories.items()
                }, "records": len(ids)})
            except (Unverified, OSError, ValueError, KeyError, TypeError):
                unavailable += 1
        if socket_path(effective_endpoint(endpoint_env)) != socket or identity(socket, env) != daemon:
            raise Unverified("Docker endpoint or daemon changed")
        return disk, {"status": "report only", "providerEstimates": provider, "builders": builders,
                      "unverifiedBuilders": unavailable,
                      "reason": "Exact cache IDs and dependency effects have no verified removal adapter.",
                      "route": route}
    except (Unverified, OSError, ValueError, KeyError, TypeError):
        return disk, {"status": "unavailable", "reason": "Verified local Docker engine unavailable.", "route": route}
