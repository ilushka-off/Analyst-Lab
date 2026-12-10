"""Locked PostgreSQL C-only public builder; never run against service data."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import tarfile
import urllib.request

HERE = Path(__file__).resolve().parent
PROVENANCE = Path("usr/share/analyst-postgres-public")
FORBIDDEN_NEEDED = re.compile(r"lib(?:stdc\+\+|icu|LLVM|readline|edit|xml2|xslt|gssapi|krb5|ldap|pam|curl|numa|uring)", re.I)


def require(value, message):
    if not value:
        raise RuntimeError(message)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run(command, *, cwd=None, environment=None, capture=False):
    result = subprocess.run(command, cwd=cwd, env=environment, check=True,
                            stdout=subprocess.PIPE if capture else None, text=True)
    return result.stdout


def download(row, destination):
    require(row["url"].startswith(("https://ftp.postgresql.org/pub/source/v18.7/",
                                   "https://raw.githubusercontent.com/tianon/gosu/1.20/")), "Unreviewed source endpoint")
    require(0 < row["bytes"] <= 32 * 1024**2 and re.fullmatch(r"[a-f0-9]{64}", row["sha256"]), "Invalid source lock")
    with urllib.request.urlopen(row["url"], timeout=45) as response:
        raw = response.read(row["bytes"] + 1)
    require(len(raw) == row["bytes"] and hashlib.sha256(raw).hexdigest() == row["sha256"], "Locked source bytes differ")
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(raw)


def extract_source(archive, destination, version):
    require(not destination.exists(), "Use a fresh disposable build directory")
    with tarfile.open(archive, "r:bz2") as bundle:
        members = bundle.getmembers()
        require(len(members) <= 20000 and sum(item.size for item in members) <= 256 * 1024**2, "Source archive exceeds budget")
        names = set()
        for item in members:
            name = PurePosixPath(item.name)
            require(not name.is_absolute() and ".." not in name.parts and name.parts[0] == "postgresql-" + version,
                    "Source member escaped its release directory")
            require(item.name not in names and (item.isfile() or item.isdir()) and item.size <= 16 * 1024**2,
                    "Duplicate, linked or oversized source member")
            names.add(item.name)
        destination.mkdir(parents=True)
        for item in members:
            target = destination / item.name
            if item.isdir():
                target.mkdir(mode=0o755, parents=True, exist_ok=True)
            else:
                target.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
                with bundle.extractfile(item) as source, target.open("xb") as output:
                    shutil.copyfileobj(source, output)
                target.chmod(item.mode & 0o755)
    return destination / ("postgresql-" + version)


def compiled_elfs(root):
    records = []
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.is_symlink():
            continue
        with path.open("rb") as stream:
            if stream.read(4) != b"\x7fELF":
                continue
        dynamic = run(["readelf", "--dynamic", str(path)], capture=True)
        needed = sorted(re.findall(r"\(NEEDED\).*Shared library: \[([^\]]+)\]", dynamic))
        require(not any(FORBIDDEN_NEEDED.search(name) for name in needed), "Forbidden native dependency in public PostgreSQL")
        records.append({"path": "/" + path.relative_to(root).as_posix(), "sha256": digest(path), "needed": needed})
    require(records, "PostgreSQL build produced no native executables")
    return records


def build(lock, revision):
    os_release = Path("/etc/os-release").read_text()
    require('ID=debian' in os_release and 'VERSION_CODENAME=bookworm' in os_release, "Public PostgreSQL builder must use Debian bookworm")
    architecture = run(["dpkg", "--print-architecture"], capture=True).strip()
    require(architecture in {"amd64", "arm64"}, "Unreviewed native architecture")
    work, output = Path("/build/work"), Path("/out/rootfs")
    require(not work.exists() and not output.exists(), "Disposable PostgreSQL output already exists")
    work.mkdir(parents=True)
    archive = work / ("postgresql-" + lock["version"] + ".tar.bz2")
    download(lock["source"], archive)
    source = extract_source(archive, work / "source", lock["version"])
    changes = []
    for relative, edit in lock["operationalSourceDefaults"].items():
        path = source / relative
        require(digest(path) == edit["sha256"], "Operational source default changed upstream")
        text = path.read_text()
        require(text.count(edit["from"]) == 1, "Operational source default is ambiguous")
        path.write_text(text.replace(edit["from"], edit["to"], 1))
        changes.append({"path": relative, "originalSHA256": edit["sha256"], "configuredSHA256": digest(path),
                        "from": edit["from"], "to": edit["to"]})
    environment = dict(os.environ)
    environment.update(SOURCE_DATE_EPOCH=str(lock["sourceDateEpoch"]), LC_ALL="C.UTF-8", TZ="UTC",
                       CFLAGS="-O2 -g0 -fstack-protector-strong -fno-plt", CPPFLAGS="-D_FORTIFY_SOURCE=2",
                       LDFLAGS="-Wl,-z,relro -Wl,-z,now")
    directory = work / "build"
    directory.mkdir()
    run([str(source / "configure"), *lock["configureArguments"]], cwd=directory, environment=environment)
    run(["make", "-j2"], cwd=directory, environment=environment)
    run(["make", "DESTDIR=" + str(output), "install"], cwd=directory, environment=environment)
    config = output / "usr/lib/postgresql/18/bin/pg_config"
    require(run([str(config), "--version"], capture=True).strip() == "PostgreSQL " + lock["version"], "Compiled PostgreSQL version differs")
    require(run([str(config), "--pkglibdir"], capture=True).strip() == str(output / "usr/lib/postgresql/18/lib"), "Staged PostgreSQL extension path differs")
    configured = run([str(config), "--configure"], capture=True).strip()
    require(all(flag in configured for flag in lock["configureArguments"]), "Compiled PostgreSQL configure flags differ")
    shutil.rmtree(output / "usr/include")
    for path in (output / "usr/lib/postgresql/18/lib").rglob("*.a"):
        path.unlink()
    records = compiled_elfs(output)
    provenance = output / PROVENANCE
    provenance.mkdir(parents=True)
    shutil.copyfile(source / "COPYRIGHT", provenance / "COPYRIGHT")
    download(lock["gosu"]["license"], output / "usr/local/share/licenses/gosu/LICENSE")
    inventory = run(["dpkg-query", "-W", "-f=${binary:Package}\t${Version}\t${Architecture}\n"], capture=True)
    proof = {"schemaVersion": 1, "kind": "analyst-public-postgres-source-build", "buildVerified": True,
             "releaseAccepted": False, "allOSFindingsClosed": False, "version": lock["version"], "architecture": architecture,
             "sourceRevision": revision, "source": lock["source"], "sourceLockSHA256": digest(HERE / "sources.lock.json"),
             "buildScriptSHA256": digest(Path(__file__)), "sourceDateEpoch": lock["sourceDateEpoch"],
             "configureArguments": lock["configureArguments"], "compiledConfigure": configured,
             "operationalDefaults": changes, "excludedFeatures": ["native-xml", "icu", "llvm-jit", "readline", "gssapi", "ldap", "pam", "libcurl", "libnuma", "liburing", "plperl", "plpython", "pltcl"],
             "retainedFeatures": ["plpgsql", "openssl", "zlib", "lz4", "zstd", "builtin-pg_unicode_fast"],
             "buildPackageInventory": inventory.splitlines(), "compiledPostgresELF": records,
             "completeRuntimeELFInventory": False, "existingVolumeCompatibilityTested": False,
             "independentByteIdenticalRebuildClaimed": False}
    (provenance / "provenance.json").write_text(json.dumps(proof, indent=2) + "\n")
    print(json.dumps({"buildVerified": True, "version": lock["version"], "architecture": architecture, "compiledELFFiles": len(records)}))


def finalize(lock, root, revision):
    require(root.resolve() != Path("/") and root.is_dir() and not root.is_symlink(), "Finalize only a staged runtime filesystem")
    path = root / PROVENANCE / "provenance.json"
    proof = json.loads(path.read_text())
    architecture = proof["architecture"]
    require(proof["sourceRevision"] == revision and proof["sourceLockSHA256"] == digest(HERE / "sources.lock.json"),
            "Staged PostgreSQL build identity differs")
    binary = root / "usr/local/bin/gosu"
    require(digest(binary) == lock["gosu"]["binarySHA256"][architecture], "Pinned upstream gosu bytes differ")
    require(digest(root / "usr/local/share/licenses/gosu/LICENSE") == lock["gosu"]["license"]["sha256"], "Gosu license differs")
    audit = root / PROVENANCE / "native-cpp.json"
    require(audit.is_file() and 0 < audit.stat().st_size <= 4 * 1024**2 and isinstance(json.loads(audit.read_text()), dict),
            "Native C++ exclusion audit is missing")
    proof["upstreamToolsImage"] = lock["upstreamToolsImage"]
    proof["gosu"] = {"version": lock["gosu"]["version"], "sha256": digest(binary), "license": lock["gosu"]["license"]}
    proof["entrypointSHA256"] = digest(root / "usr/local/bin/docker-entrypoint.sh")
    proof["nativeCppAuditSHA256"] = digest(audit)
    proof["nativeCppExclusionSourceSHA256"] = digest(Path("/build/native_cpp.py"))
    proof["runtimeLocalesRequired"] = ["C.UTF-8", "en_US.utf8"]
    proof["packageMetadataPreserved"] = True
    proof["limitations"] = lock["limitations"]
    path.write_text(json.dumps(proof, indent=2) + "\n")
    print(json.dumps({"stagedRuntimeVerified": True, "architecture": architecture, "releaseAccepted": False}))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=["build", "finalize"])
    parser.add_argument("--source-revision", default="working-tree")
    parser.add_argument("--root", type=Path, default=Path("/target"))
    args = parser.parse_args(argv)
    require(args.source_revision == "working-tree" or re.fullmatch(r"[a-f0-9]{40}", args.source_revision), "Invalid source revision")
    lock = json.loads((HERE / "sources.lock.json").read_text())
    require(lock["schemaVersion"] == 1 and lock["version"] == "18.7" and lock["major"] == "18", "Unexpected PostgreSQL source lock")
    if args.phase == "build":
        build(lock, args.source_revision)
    else:
        finalize(lock, args.root, args.source_revision)


if __name__ == "__main__":
    main()
