"""Validate portable CI artifacts and prepare an entirely local dependency review.

No SBOM, source, image or artifact is uploaded. No image is pulled, published or
executed. Optional govulncheck reads the actual target ELF against a file:// Go
vulnerability database; the target executable is never run. Final acceptance is
always a separate per-advisory review, especially for a different architecture.
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import zipfile

ROLES = ("api", "postgres", "nginx", "redis")
SHA = re.compile(r"[a-f0-9]{64}\Z")
REVISION = re.compile(r"[a-f0-9]{40}\Z")
IMAGE = re.compile(r"sha256:[a-f0-9]{64}\Z")
ELF_MACHINE = {"amd64": 62, "arm64": 183}


def require(value, message):
    if not value:
        raise ValueError(message)


def sha256(raw):
    return hashlib.sha256(raw).hexdigest()


def read_file(root, relative, limit):
    value = PurePosixPath(relative)
    require(not value.is_absolute() and value.parts and all(p not in {".", ".."} for p in value.parts), "Unsafe artifact path")
    path = root.joinpath(*value.parts)
    for component in [path, *path.parents]:
        if component == root:
            break
        require(not component.is_symlink(), "Artifact symlinks are refused")
    require(path.is_file() and path.stat().st_size <= limit, "Missing or oversized public artifact: " + relative)
    raw = path.read_bytes()
    require(len(raw) <= limit, "Public artifact grew beyond its limit")
    return raw


def canonical_packages(raw):
    lines = sorted(line.strip() for line in raw.decode("utf-8").splitlines() if line.strip())
    require(lines and all(len(line) <= 1024 and "\x00" not in line for line in lines), "Invalid native package inventory")
    return ("\n".join(lines) + "\n").encode("utf-8")


def logical_packages(raw, role):
    lines = canonical_packages(raw).decode().splitlines()
    if role in {"api", "postgres"}:
        records = set()
        for line in lines:
            fields = line.split("\t")
            require(len(fields) == 3 and all(fields), "Expected the exact tab-separated dpkg inventory")
            name = re.sub(r":(?:amd64|arm64)$", "", fields[0])
            records.add((name, fields[1]))
        return records
    return {(line, "") for line in lines}


def spdx_packages(raw):
    value = json.loads(raw)
    require(str(value.get("spdxVersion", "")).startswith("SPDX-2.") and isinstance(value.get("packages"), list)
            and 0 < len(value["packages"]) <= 20000, "Expected a bounded complete SPDX-2 document")
    records = set()
    for package in value["packages"]:
        for reference in package.get("externalRefs", []):
            if reference.get("referenceType") == "purl":
                purl = reference.get("referenceLocator")
                require(isinstance(purl, str) and purl.startswith("pkg:") and len(purl) <= 4096, "Invalid SPDX purl")
                if not purl.startswith("pkg:oci/"):
                    records.add(purl)
    require(records, "SPDX has no package URLs")
    return sorted(records)


def validate_elf(raw, architecture):
    require(len(raw) >= 64 and raw[:6] == b"\x7fELF\x02\x01", "Expected a 64-bit little-endian ELF")
    require(int.from_bytes(raw[18:20], "little") == ELF_MACHINE[architecture], "ELF architecture differs from CI proof")


def validate_artifact(root, revision, architecture, reference=None):
    require(REVISION.fullmatch(revision) and architecture in ELF_MACHINE, "An exact revision and supported architecture are required")
    proof_raw = read_file(root, "public-ci.json", 1024**2)
    proof = json.loads(proof_raw)
    require(proof.get("scope") == "public-profile-native-ci" and proof.get("sourceRevision") == revision
            and proof.get("architecture") == architecture and proof.get("passed") is True
            and proof.get("cleaned") is True, "CI source, platform, tests or cleanup were not accepted")
    require(set(proof.get("images", {})) == set(ROLES), "CI service inventory differs")
    output = {"schemaVersion": 1, "scope": "portable-public-ci-artifact-review", "validated": True,
              "releaseAccepted": False, "sourceRevision": revision, "architecture": architecture,
              "ciProofSHA256": sha256(proof_raw), "images": {},
              "limitations": ["No external SBOM service is contacted.",
                              "Matching package versions are review candidates, not cross-architecture acceptance.",
                              "Every target-architecture finding still needs an applicable primary-vendor/feature disposition."]}
    accepted = proof.get("packageInventories", {}).get("linux/" + architecture, {})
    for role, meta in proof["images"].items():
        require(IMAGE.fullmatch(meta.get("imageId", "")) and meta.get("architecture") == architecture, "CI image identity differs")
        sbom = read_file(root, "images/" + role + "-sbom.spdx.json", 64 * 1024**2)
        packages = canonical_packages(read_file(root, "images/" + role + "-packages.txt", 512 * 1024))
        require(SHA.fullmatch(meta.get("sbomSHA256", "")) and sha256(sbom) == meta["sbomSHA256"], "SPDX bytes differ from CI manifest")
        fingerprint = sha256(packages)
        require(fingerprint == meta.get("packageInventorySha256") == accepted.get(role), "Native package fingerprint differs")
        record = {"imageId": meta["imageId"], "packageInventorySHA256": fingerprint,
                  "sbomSHA256": sha256(sbom), "packageURLs": spdx_packages(sbom),
                  "architectureReviewAccepted": False}
        if reference:
            paths = [reference / (role + "-os-packages.txt"), reference / "images" / (role + "-packages.txt")]
            candidates = [p for p in paths if p.is_file() and not p.is_symlink()]
            require(len(candidates) == 1, "Reference package inventory is missing or ambiguous")
            reference_raw = candidates[0].read_bytes()
            require(len(reference_raw) <= 512 * 1024, "Reference package inventory exceeds its bound")
            old, new = logical_packages(reference_raw, role), logical_packages(packages, role)
            record["sameComponentVersionsIgnoringArchitecture"] = old == new
            record["addedOrChangedComponents"] = sorted(new - old)
            record["removedOrChangedComponents"] = sorted(old - new)
            record["referenceCanonicalPackageSHA256"] = sha256(canonical_packages(reference_raw))
        output["images"][role] = record
    gosu = read_file(root, "images/postgres-gosu-" + architecture, 16 * 1024**2)
    license_raw = read_file(root, "images/postgres-gosu-LICENSE.txt", 64 * 1024)
    validate_elf(gosu, architecture)
    metadata = proof.get("gosu", {})
    require(metadata.get("imageId") == proof["images"]["postgres"]["imageId"]
            and metadata.get("binarySHA256") == sha256(gosu)
            and metadata.get("licenseSHA256") == sha256(license_raw), "Gosu image, binary or license bytes differ")
    output["gosu"] = {"binarySHA256": sha256(gosu), "licenseSHA256": sha256(license_raw),
                      "elfMachine": ELF_MACHINE[architecture], "targetExecuted": False}
    return output


def extract_go_database(archive, output):
    require(not output.exists() and not output.is_symlink(), "Use a new Go database directory")
    require(archive.is_file() and not archive.is_symlink() and archive.stat().st_size <= 128 * 1024**2, "Go database archive is missing or oversized")
    selected = {}
    with zipfile.ZipFile(archive) as bundle:
        entries = bundle.infolist()
        require(len(entries) <= 100000 and sum(x.file_size for x in entries) <= 768 * 1024**2, "Go database archive exceeds its bound")
        for item in entries:
            name = PurePosixPath(item.filename)
            require(not name.is_absolute() and ".." not in name.parts and not stat.S_ISLNK(item.external_attr >> 16), "Unsafe Go database member")
            keep = item.filename in {"index/db.json", "index/modules.json", "index/vulns.json"} or bool(re.fullmatch(r"ID/GO-\d{4}-\d+\.json", item.filename))
            if keep:
                require(item.filename not in selected and item.file_size <= 32 * 1024**2, "Duplicate or oversized Go database member")
                selected[item.filename] = item
    require({"index/db.json", "index/modules.json"} <= selected.keys(), "Go database indexes are missing")
    output.mkdir(mode=0o700, parents=True)
    with zipfile.ZipFile(archive) as bundle:
        for name, item in selected.items():
            path = output / name
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            path.write_bytes(bundle.read(item))
    return {"archiveSHA256": sha256(archive.read_bytes()), "files": len(selected),
            "database": json.loads((output / "index/db.json").read_text())}


def analyze_gosu(root, architecture, tool, tool_sha256, database, report):
    require(tool.is_file() and not tool.is_symlink() and SHA.fullmatch(tool_sha256)
            and sha256(tool.read_bytes()) == tool_sha256, "Analyzer executable SHA-256 differs")
    require(database.is_dir() and not database.is_symlink() and (database / "index/modules.json").is_file(), "A local Go database is required")
    require(not report.exists() and not report.is_symlink(), "Use a new analyzer report file")
    args = [str(tool), "-mode", "binary", "-format", "json", "-db", database.resolve().as_uri(),
            str(root / "images" / ("postgres-gosu-" + architecture))]
    result = subprocess.run(args, capture_output=True, timeout=180, env={**os.environ, "GOTELEMETRY": "off"})
    require(result.returncode == 0, "Local govulncheck analysis failed")
    require(len(result.stdout) <= 64 * 1024**2, "Local analyzer report exceeds its bound")
    report.write_bytes(result.stdout)
    decoder, rest, events = json.JSONDecoder(), result.stdout.decode("utf-8"), []
    while rest.strip():
        rest = rest.lstrip(); value, count = decoder.raw_decode(rest)
        events.append(value); rest = rest[count:]
    configurations = [x["config"] for x in events if "config" in x]
    require(len(configurations) == 1 and configurations[0].get("scan_mode") == "binary"
            and configurations[0].get("scan_level") == "symbol"
            and configurations[0].get("db", "").startswith("file:"), "Analyzer did not use local binary symbol analysis")
    findings = [x["finding"] for x in events if "finding" in x]
    return {"reportSHA256": sha256(result.stdout), "toolSHA256": tool_sha256,
            "databaseIndexSHA256": sha256((database / "index/modules.json").read_bytes()),
            "configuration": configurations[0], "targetExecuted": False,
            "symbolFindings": [x for x in findings if any(t.get("function") for t in x.get("trace", []))],
            "moduleOrPackageFindingCount": len(findings)}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    extract = commands.add_parser("extract-go-db")
    extract.add_argument("--archive", type=Path, required=True)
    extract.add_argument("--output", type=Path, required=True)
    review = commands.add_parser("review")
    review.add_argument("--artifact-dir", type=Path, required=True)
    review.add_argument("--expected-revision", required=True)
    review.add_argument("--architecture", choices=sorted(ELF_MACHINE), required=True)
    review.add_argument("--reference-packages-dir", type=Path)
    review.add_argument("--output", type=Path, required=True)
    review.add_argument("--govulncheck", type=Path)
    review.add_argument("--govulncheck-sha256")
    review.add_argument("--go-db", type=Path)
    args = parser.parse_args(argv)
    if args.action == "extract-go-db":
        print(json.dumps(extract_go_database(args.archive, args.output)))
        return 0
    root = args.artifact_dir.resolve()
    require(root.is_dir() and not args.artifact_dir.is_symlink(), "Artifact directory is missing or symlinked")
    require(not args.output.exists() and not args.output.is_symlink(), "Use a new local review output directory")
    proof = validate_artifact(root, args.expected_revision, args.architecture, args.reference_packages_dir)
    args.output.mkdir(mode=0o700, parents=True)
    if args.govulncheck:
        require(args.govulncheck_sha256 and args.go_db, "An exact analyzer hash and local database are required")
        proof["gosuAnalysis"] = analyze_gosu(root, args.architecture, args.govulncheck,
            args.govulncheck_sha256, args.go_db, args.output / "gosu-govulncheck.json")
    proof["reviewedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    (args.output / "review.json").write_text(json.dumps(proof, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"validated": True, "releaseAccepted": False, "architecture": args.architecture,
                      "path": str(args.output / "review.json")}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
