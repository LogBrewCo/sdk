#!/usr/bin/env python3
"""Write the packages.lock.json that `dotnet restore --locked-mode` checks.

The smoke scripts restore scratch .NET projects. This script writes the lock
file for such a project, so restore takes each package at a known SHA-512 and
refuses a package with other contents:

- Third-party packages come from scripts/lockfiles/nuget/logbrew-dotnet/
  packages.lock.json, which Dependabot keeps on the newest stable releases.
- Each NUPKG is a LogBrew package under test. The lock takes the SHA-512 of
  that file.
- The .NET SDK adds packages such as ILLink and ILCompiler, at versions that
  change with each SDK release. A release check restores the LogBrew packages
  that the release published (--from-feed). The repository cannot hold hashes
  for these packages, so the lock takes them from the feed.

The direct references come from the restore graph that MSBuild writes for
PROJECT, so they include the packages that the SDK adds.

Usage:
  python3 scripts/nuget_locked.py PROJECT [--runtime RID] [--source SOURCE]...
      [--from-feed ID]... [NUPKG...]
To update the third-party lock file after a version change in its project:
  dotnet restore scripts/lockfiles/nuget/logbrew-dotnet --force-evaluate
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import re
import shutil
import struct
import subprocess
import tempfile
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

TEMPLATE = Path(__file__).resolve().parent / "lockfiles" / "nuget" / "logbrew-dotnet" / "packages.lock.json"
PUBLIC_SOURCE = "https://api.nuget.org/v3/index.json"
TYPE_ORDER = {"Direct": 0, "Transitive": 1, "Project": 2}


@dataclass(frozen=True)
class Package:
    id: str
    version: str
    content_hash: str
    groups: dict[str, dict[str, str]]
    runtimes: dict[str, dict[str, str]]


Fetch = Callable[[str, str], Package]


def short_range(value: str) -> str:
    """Write a version range the way a lock file writes a dependency."""
    match = re.fullmatch(r"\[\s*([^,\s]+)\s*,\s*\)", value.strip())
    return match[1] if match else value.strip()


def lowest_version(value: str) -> str:
    match = re.match(r"[\[(]?\s*([^,\s\])]+)", value)
    if not match:
        raise SystemExit(f"cannot read a version from {value!r}")
    return match[1]


def content_hash(data: bytes) -> str:
    """Return the hash that NuGet checks: the SHA-512 of the package without
    its signature file, as SignedPackageArchiveUtility.GetPackageContentHash
    computes it. A feed signs a package after upload, so the hash stays the
    same for the signed and the unsigned file."""
    end = data.rindex(b"PK\x05\x06")
    entries_on_disk, entries, directory_size, directory_offset = struct.unpack_from("<HHII", data, end + 8)
    records = []
    position = directory_offset
    for _ in range(entries):
        name_length, extra_length, comment_length = struct.unpack_from("<HHH", data, position + 28)
        (offset,) = struct.unpack_from("<I", data, position + 42)
        size = 46 + name_length + extra_length + comment_length
        records.append({"position": position, "size": size, "offset": offset,
                        "name": data[position + 46:position + 46 + name_length]})
        position += size
    records.sort(key=lambda record: record["offset"])
    for current, following in zip(records, [*records[1:], {"offset": directory_offset}], strict=True):
        current["entry"] = following["offset"] - current["offset"]
    signature = next((record for record in records if record["name"] == b".signature.p7s"), None)
    digest = hashlib.sha512()
    if signature is None:
        digest.update(data)
        return base64.b64encode(digest.digest()).decode()
    kept = [record for record in records if record is not signature]
    digest.update(data[:kept[0]["offset"]])
    for record in kept:
        digest.update(data[record["offset"]:record["offset"] + record["entry"]])
    for record in sorted(kept, key=lambda record: record["position"]):
        start = record["position"]
        moved = signature["entry"] if record["offset"] > signature["offset"] else 0
        digest.update(data[start:start + 42])
        digest.update(struct.pack("<I", record["offset"] - moved))
        digest.update(data[start + 46:start + record["size"]])
    digest.update(data[end:end + 8])
    digest.update(struct.pack("<HHII", entries_on_disk - 1, entries - 1,
                              directory_size - signature["size"], directory_offset - signature["entry"]))
    digest.update(data[end + 20:])
    return base64.b64encode(digest.digest()).decode()


def read_nupkg(path: Path) -> Package:
    with zipfile.ZipFile(path) as archive:
        names = archive.namelist()
        nuspec = next(name for name in names if "/" not in name and name.endswith(".nuspec"))
        metadata = ET.fromstring(archive.read(nuspec)).find("{*}metadata")
        runtime_json = json.loads(archive.read("runtime.json")) if "runtime.json" in names else {}
    if metadata is None:
        raise SystemExit(f"{path} has no nuspec metadata")
    package_id = metadata.findtext("{*}id") or ""
    groups = {
        group.get("targetFramework", ""): {
            dependency.get("id", ""): short_range(dependency.get("version", ""))
            for dependency in group.findall("{*}dependency")
        }
        for group in metadata.findall("{*}dependencies/{*}group")
    }
    runtimes = {
        rid: {dependency: short_range(version) for dependency, version in parents[package_id].items()}
        for rid, parents in runtime_json.get("runtimes", {}).items()
        if isinstance(parents, dict) and parents.get(package_id)
    }
    return Package(package_id, metadata.findtext("{*}version") or "", content_hash(path.read_bytes()), groups, runtimes)


def framework_rank(name: str) -> tuple[int, int, int] | None:
    name = name.lower().lstrip(".")
    match = re.fullmatch(r"net(\d+)\.(\d+)", name)
    if match and int(match[1]) >= 5:
        return (1, int(match[1]), int(match[2]))
    match = re.fullmatch(r"netstandard(\d+)\.(\d+)", name)
    if match:
        return (0, int(match[1]), int(match[2]))
    return None


def lock_target(framework: str) -> str:
    match = re.fullmatch(r"netstandard(\d+\.\d+)", framework)
    if match:
        return f".NETStandard,Version=v{match[1]}"
    if framework_rank(framework) is None:
        raise SystemExit(f"unsupported target framework {framework}")
    return framework


def dependencies_for(package: Package, framework: str) -> dict[str, str]:
    """Return the dependencies of the nuspec group nearest to framework."""
    target = framework_rank(framework)
    best: tuple[tuple[int, int, int], dict[str, str]] | None = None
    for name, dependencies in package.groups.items():
        rank = framework_rank(name)
        if rank is None or target is None or rank > target:
            continue
        if best is None or rank > best[0]:
            best = (rank, dependencies)
    return dict(best[1]) if best else {}


def ordered(entries: dict[str, dict]) -> dict[str, dict]:
    return dict(sorted(entries.items(), key=lambda item: (TYPE_ORDER[item[1]["type"]], item[0].lower())))


class Target:
    """The lock file section of one target framework."""

    def __init__(self, framework: str, pinned: dict[str, dict], local: dict[str, Package],
                 feed: set[str], fetch: Fetch) -> None:
        self.framework = framework
        self.pinned = pinned
        self.local = local
        self.feed = set(feed)
        self.fetch = fetch
        self.entries: dict[str, dict] = {}
        self.packages: dict[str, Package] = {}

    def resolve(self, package_id: str, requested: str) -> dict:
        if package_id in self.local:
            return self.from_package(self.local[package_id])
        if package_id in self.pinned:
            pinned = self.pinned[package_id]
            entry = {"resolved": pinned["resolved"], "contentHash": pinned["contentHash"]}
            if pinned.get("dependencies"):
                entry["dependencies"] = dict(pinned["dependencies"])
            return entry
        if package_id in self.feed:
            return self.from_package(self.fetch(package_id, lowest_version(requested)))
        raise SystemExit(f"{package_id} is not in {TEMPLATE}; add it to the project beside that file")

    def from_package(self, package: Package) -> dict:
        self.packages[package.id] = package
        self.feed.update(dependency for rid in package.runtimes.values() for dependency in rid)
        entry = {"resolved": package.version, "contentHash": package.content_hash}
        dependencies = dependencies_for(package, self.framework)
        if dependencies:
            entry["dependencies"] = dependencies
        return entry

    def add_direct(self, package_id: str, requested: str) -> None:
        self.entries[package_id] = {"type": "Direct", "requested": requested, **self.resolve(package_id, requested)}

    def add_project(self, name: str, dependencies: dict[str, str]) -> None:
        self.entries[name] = {"type": "Project", "dependencies": dependencies}

    def add_transitive(self) -> None:
        pending = [item for entry in list(self.entries.values()) for item in entry.get("dependencies", {}).items()]
        while pending:
            package_id, requested = pending.pop()
            if package_id in self.entries:
                continue
            entry = {"type": "Transitive", **self.resolve(package_id, requested)}
            self.entries[package_id] = entry
            pending.extend(entry.get("dependencies", {}).items())

    def runtime(self, rid: str) -> dict[str, dict]:
        """Return the section of RID: the packages with dependencies only for RID."""
        entries: dict[str, dict] = {}
        pending: list[tuple[str, str]] = []
        for package_id, package in self.packages.items():
            extra = package.runtimes.get(rid)
            if extra and package_id in self.entries:
                entry = dict(self.entries[package_id])
                entry["dependencies"] = {**entry.get("dependencies", {}), **extra}
                entries[package_id] = entry
                pending.extend(extra.items())
        while pending:
            package_id, requested = pending.pop()
            if package_id not in entries:
                entries[package_id] = {"type": "Transitive", **self.resolve(package_id, requested)}
                pending.extend(entries[package_id].get("dependencies", {}).items())
        return ordered(entries)


def compose(graph: dict, project_path: str, template: dict, *, local: dict[str, Package],
            from_feed: set[str], fetch: Fetch) -> dict:
    """Return the lock file of the project at project_path in a restore graph."""
    projects = graph["projects"]
    project = projects[project_path]
    sections: dict[str, dict] = {}
    for alias, framework in project["frameworks"].items():
        name = framework.get("framework", alias)
        key = lock_target(name)
        packages = {
            package_id: dependency
            for package_id, dependency in framework.get("dependencies", {}).items()
            if dependency.get("target", "Package") == "Package"
        }
        automatic = {package_id for package_id, dependency in packages.items() if dependency.get("autoReferenced")}
        target = Target(name, template["dependencies"].get(key, {}), local, from_feed | automatic, fetch)
        for package_id, dependency in packages.items():
            target.add_direct(package_id, dependency["version"])
        for reference in project["restore"]["frameworks"][alias].get("projectReferences", {}):
            referenced = projects[reference]
            if referenced["restore"]["frameworks"][alias].get("projectReferences"):
                raise SystemExit(f"{reference} references other projects; this script does not follow them")
            target.add_project(referenced["restore"]["projectName"].lower(), {
                package_id: dependency["version"]
                for package_id, dependency in referenced["frameworks"][alias].get("dependencies", {}).items()
                if dependency.get("target", "Package") == "Package" and dependency.get("suppressParent") != "All"
            })
        target.add_transitive()
        sections[key] = ordered(target.entries)
        for rid in project.get("runtimes", {}):
            sections[f"{key}/{rid}"] = target.runtime(rid)
    return {"version": 1, "dependencies": dict(sorted(sections.items()))}


def restore_graph(project: Path, runtime: str | None, workdir: Path) -> dict:
    output = workdir / "restore-graph.json"
    command = [
        "dotnet", "msbuild", str(project), "-nologo", "-verbosity:quiet",
        "-target:GenerateRestoreGraphFile", f"-property:RestoreGraphOutputPath={output}",
    ]
    if runtime:
        command.append(f"-property:RuntimeIdentifier={runtime}")
    subprocess.run(command, check=True, stdout=subprocess.DEVNULL)
    return json.loads(output.read_text(encoding="utf-8"))


def feed_fetch(sources: list[str], workdir: Path) -> Fetch:
    bases: dict[str, str] = {}

    def package_base(source: str) -> str:
        if source not in bases:
            with urllib.request.urlopen(source, timeout=60) as response:
                index = json.load(response)
            bases[source] = next(
                resource["@id"] for resource in index["resources"]
                if resource["@type"].startswith("PackageBaseAddress/3.0.0")
            )
        return bases[source]

    def fetch(package_id: str, version: str) -> Package:
        lower = f"{package_id.lower()}/{version.lower()}/{package_id.lower()}.{version.lower()}.nupkg"
        for source in sources:
            folder = Path(source)
            if folder.is_dir():
                names = {f"{package_id}.{version}.nupkg".lower(), lower.rsplit("/", 1)[1]}
                found = [path for path in folder.rglob("*.nupkg") if path.name.lower() in names]
                if found:
                    return read_nupkg(found[0])
                continue
            target = workdir / lower.rsplit("/", 1)[1]
            try:
                with (
                    urllib.request.urlopen(package_base(source) + lower, timeout=300) as response,
                    target.open("wb") as file,
                ):
                    shutil.copyfileobj(response, file)
            except urllib.error.HTTPError as error:
                if error.code == 404:
                    continue
                raise
            return read_nupkg(target)
        raise SystemExit(f"no source has {package_id} {version}")

    return fetch


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    parser.add_argument("project", type=Path)
    parser.add_argument("nupkg", nargs="*", type=Path)
    parser.add_argument("--runtime")
    parser.add_argument("--source", action="append", default=[])
    parser.add_argument("--from-feed", action="append", default=[])
    args = parser.parse_args()

    project = args.project.resolve()
    local = {package.id: package for package in map(read_nupkg, args.nupkg)}
    template = json.loads(TEMPLATE.read_text(encoding="utf-8"))
    with tempfile.TemporaryDirectory(prefix="nuget-locked-") as workdir:
        graph = restore_graph(project, args.runtime, Path(workdir))
        key = next(path for path in graph["projects"] if Path(path).resolve() == project)
        lock = compose(graph, key, template, local=local, from_feed=set(args.from_feed),
                       fetch=feed_fetch(args.source or [PUBLIC_SOURCE], Path(workdir)))
    (project.parent / "packages.lock.json").write_text(json.dumps(lock, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
