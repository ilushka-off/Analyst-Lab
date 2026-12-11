"""Collect exact local-image inventory and dated Docker Scout reports.

This produces dependency evidence, not release acceptance. Unreviewed findings
remain UNKNOWN. It never pulls an application image, mounts installation data,
publishes a port, starts a database, or changes running services.
"""
from __future__ import annotations

import argparse
import collections
import datetime
import hashlib
import json
from pathlib import Path
import re
import subprocess
import uuid

ROLES = ("api", "postgres", "nginx", "redis")
IMAGE_ID = re.compile(r"sha256:[a-f0-9]{64}\Z")
OWNER = "org.analyst.public-image-qa"


def require(value, message):
    if not value:
        raise ValueError(message)


def image_id(value):
    require(isinstance(value, str) and IMAGE_ID.fullmatch(value), "An exact local sha256 image ID is required")
    return value


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def command(args, *, timeout=180):
    result = subprocess.run(args, capture_output=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError("Dependency evidence command failed: " + " ".join(args[:3]) + "\n" + result.stderr.decode(errors="replace")[-4000:])
    return result.stdout


def summarize_sarif(report):
    counts = collections.Counter()
    occurrence_counts = collections.Counter()
    findings = {}
    for run in report.get("runs", []):
        rules = run.get("tool", {}).get("driver", {}).get("rules", [])
        for item in run.get("results", []):
            index = item.get("ruleIndex")
            require(type(index) is int and 0 <= index < len(rules), "Scout SARIF result has no exact rule")
            rule = rules[index]
            require(item.get("ruleId") == rule.get("id"), "Scout SARIF rule identity differs")
            properties = rule.get("properties", {})
            severity = str(properties.get("cvssV3_severity", "UNSPECIFIED")).upper()
            if severity not in {"CRITICAL", "HIGH", "MEDIUM", "LOW", "UNSPECIFIED"}:
                severity = "UNSPECIFIED"
            occurrence_counts[severity] += 1
            packages = properties.get("purls", [])
            key = (rule["id"], tuple(sorted(packages)))
            if key not in findings:
                counts[severity] += 1
                findings[key] = {"id": rule["id"], "severity": severity,
                    "packages": packages, "fixedVersion": properties.get("fixed_version"),
                    "status": "UNKNOWN", "reference": rule.get("helpUri"), "occurrences": 0}
            findings[key]["occurrences"] += 1
    require(report.get("version") == "2.1.0" and report.get("runs"), "Expected a complete SARIF 2.1.0 report")
    return {"counts": dict(counts), "occurrenceCounts": dict(occurrence_counts), "findings": list(findings.values())}


def canonical_package_inventory(runtime):
    lines = runtime.decode("utf-8").splitlines()
    begin, end = "PACKAGE_INVENTORY_BEGIN", "PACKAGE_INVENTORY_END"
    require(lines.count(begin) == lines.count(end) == 1, "Runtime inventory markers are incomplete")
    first, last = lines.index(begin), lines.index(end)
    require(first < last, "Runtime inventory markers are reversed")
    packages = sorted(line.strip() for line in lines[first + 1:last] if line.strip())
    require(packages and all("\x00" not in line for line in packages), "Runtime package inventory is empty or invalid")
    return ("\n".join(packages) + "\n").encode("utf-8")


def runtime_inventory(meta, role, owner):
    name = owner + "-" + role
    args = ["docker", "run", "--rm", "--pull=never", "--name", name,
            "--label", OWNER + "=" + owner, "--network=none", "--read-only",
            "--cap-drop=ALL", "--security-opt=no-new-privileges", "--memory=256m",
            "--cpus=0.5", "--pids-limit=64", "--tmpfs", "/tmp:rw,noexec,nosuid,size=8m,mode=1777"]
    for destination in (meta.get("Config", {}).get("Volumes") or {}):
        require(destination.startswith("/") and destination not in {"/", "/tmp"} and ":" not in destination,
                "Image volume conflicts with bounded inventory")
        args += ["--tmpfs", destination + ":rw,noexec,nosuid,size=1m,mode=1777"]
    script = """set -eu
cat /etc/os-release
printf '%s\\n' 'PACKAGE_INVENTORY_BEGIN'
if command -v dpkg-query >/dev/null; then
  dpkg-query -W -f='${binary:Package}\\t${Version}\\t${Architecture}\\n'
else
  apk --no-network info -v
fi
printf '%s\\n' 'PACKAGE_INVENTORY_END'
if command -v /usr/local/bin/analyst-xml-probe >/dev/null; then
  /usr/local/bin/analyst-xml-probe
  sha256sum /usr/share/analyst-parser/provenance.json /usr/lib/*/libxml2.so.2
fi
python_probe=""
if [ -x /app/backend/.venv/bin/python ]; then python_probe=/app/backend/.venv/bin/python
elif command -v python3 >/dev/null; then python_probe=$(command -v python3)
fi
if [ -n "$python_probe" ]; then
  "$python_probe" -c 'import json,sys,os,importlib.util,importlib.metadata; spec=importlib.util.find_spec("pyexpat"); print(json.dumps({"python":sys.version,"expatAvailable":spec is not None,"expat":__import__("pyexpat").EXPAT_VERSION if spec else None,"elementTreeExtensionAvailable":importlib.util.find_spec("_elementtree") is not None,"sqliteExtensionAvailable":importlib.util.find_spec("_sqlite3") is not None,"pipAvailable":importlib.util.find_spec("pip") is not None,"publicImage":os.environ.get("ANALYST_PUBLIC_IMAGE"),"reducedImage":os.environ.get("ANALYST_REDUCED_IMAGE"),"pythonPackages":sorted([(p.metadata["Name"],p.version) for p in importlib.metadata.distributions()])}))'
fi
printf '%s\\n' 'NATIVE_XML_FILES_BEGIN'
for library_root in /usr/lib /usr/local/lib /app/backend/.venv; do
  if [ -d "$library_root" ]; then
    find "$library_root" -type f \\( -name 'libexpat*.so*' -o -name 'libexpat*.a' -o -name 'pyexpat*.so' -o -name 'libxml2*.so*' -o -name 'libsqlite3*.so*' \\) -print
  fi
done
printf '%s\\n' 'NATIVE_XML_FILES_END'
for program in ffmpeg ffprobe; do
  if command -v "$program"; then echo "MEDIA_PROGRAM_PRESENT=$program"; fi
done
"""
    args += ["--entrypoint", "/bin/sh", meta["Id"], "-c", script]
    try:
        return command(args, timeout=60)
    finally:
        check = subprocess.run(["docker", "container", "inspect", name], capture_output=True)
        if check.returncode == 0:
            rows = json.loads(check.stdout)
            if len(rows) == 1 and rows[0].get("Config", {}).get("Labels", {}).get(OWNER) == owner:
                command(["docker", "rm", "--force", rows[0]["Id"]], timeout=30)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    for role in ROLES:
        parser.add_argument("--" + role + "-id", required=True, type=image_id)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--execute", action="store_true", help="Collect inventory; default validates IDs only")
    args = parser.parse_args(argv)
    images = {role: image_id(getattr(args, role + "_id")) for role in ROLES}
    if not args.execute:
        print(json.dumps({"inputsValid": True, "executed": False, "images": images}))
        return 0
    output = args.output.resolve()
    require(not args.output.is_symlink() and not output.exists(), "Use a new evidence directory")
    metadata = {}
    for role, identity in images.items():
        rows = json.loads(command(["docker", "image", "inspect", identity]))
        require(len(rows) == 1 and rows[0]["Id"] == identity and rows[0]["Os"] == "linux", "Image identity/platform differs")
        metadata[role] = rows[0]
    owner = "public-deps-" + uuid.uuid4().hex[:12]
    output.mkdir(mode=0o700, parents=True)
    proof = {"schemaVersion": 1, "scope": "public-reduced-exact-image-inventory",
             "collected": False, "releaseAccepted": False,
             "advisoryLookupStartedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
             "scannerVersion": command(["docker", "scout", "version"]).decode(errors="replace").strip(),
             "limitations": ["Scout advisory database version is not exposed by this CLI.",
                             "Scan presence and severity do not establish runtime reachability.",
                             "UNKNOWN findings require individual review; this tool does not close a release gate.",
                             "Evidence covers only the named image IDs and architecture, not a future VPS rebuild."],
             "images": {}}
    try:
        for role, meta in metadata.items():
            inventory = output / (role + "-runtime.txt")
            runtime = runtime_inventory(meta, role, owner)
            inventory.write_bytes(runtime)
            packages = output / (role + "-os-packages.txt")
            packages.write_bytes(canonical_package_inventory(runtime))
            sbom = output / (role + "-sbom.spdx.json")
            sarif = output / (role + "-cves.sarif.json")
            reference = "local://" + meta["Id"]
            command(["docker", "scout", "sbom", "--format", "spdx", "--output", str(sbom), reference], timeout=300)
            command(["docker", "scout", "cves", "--format", "sarif", "--output", str(sarif), reference], timeout=300)
            review = summarize_sarif(json.loads(sarif.read_text()))
            proof["images"][role] = {"imageId": meta["Id"], "architecture": meta["Architecture"],
                "repoDigests": meta.get("RepoDigests", []),
                "sourceRevision": (meta.get("Config", {}).get("Labels") or {}).get("org.opencontainers.image.revision"),
                "packageInventorySHA256": sha256(packages),
                "files": {p.name: sha256(p) for p in [inventory, packages, sbom, sarif]}, **review}
        proof["collected"] = True
    finally:
        proof["finishedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        (output / "inventory.json").write_text(json.dumps(proof, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"collected": proof["collected"], "releaseAccepted": False, "path": str(output / "inventory.json")}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
