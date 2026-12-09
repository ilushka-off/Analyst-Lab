"""Build a native Debian libxml2 package with one pinned vendor security backport.

Run only in the disposable builder image. No application profile or live data
is read. Ordinary XML and legacy-consumer checks do not use CVE payloads.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import time
import urllib.request

HERE = Path(__file__).resolve().parent


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def checked_download(row, destination):
    if not re.fullmatch(r"libxml2_[A-Za-z0-9.+~_-]+\.(?:dsc|tar\.xz)", row["name"]):
        raise RuntimeError("Unexpected source archive name")
    if not row["url"].startswith("https://deb.debian.org/debian/pool/main/libx/libxml2/"):
        raise RuntimeError("Source must use the pinned Debian endpoint")
    target = destination / row["name"]
    expected_size = row["bytes"]
    if not 0 < expected_size <= 4 * 1024 * 1024:
        raise RuntimeError("Source size outside build budget")
    for attempt in range(3):
        try:
            with urllib.request.urlopen(row["url"], timeout=45) as response:
                data = response.read(expected_size + 1)
            if len(data) != expected_size or hashlib.sha256(data).hexdigest() != row["sha256"]:
                raise RuntimeError("Pinned source size/SHA-256 differs")
            target.write_bytes(data)
            return target
        except OSError:
            if attempt == 2:
                raise
            time.sleep(attempt + 1)


def run(arguments, *, cwd=None, capture=False, environment=None):
    result = subprocess.run(arguments, cwd=cwd, env=environment, check=True,
                            stdout=subprocess.PIPE if capture else None,
                            text=True)
    return result.stdout if capture else None


def exported_symbols(path):
    output = run(["nm", "--dynamic", "--defined-only", str(path)], capture=True)
    return sorted({line.split()[-1] for line in output.splitlines() if line.split()})


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", required=True, choices=["bookworm", "trixie"])
    parser.add_argument("--output", type=Path, default=Path("/out"))
    parser.add_argument("--source-revision", default="working-tree")
    args = parser.parse_args(argv)
    if args.source_revision != "working-tree" and not re.fullmatch(r"[a-f0-9]{40}", args.source_revision):
        raise RuntimeError("Unexpected source revision")
    lock = json.loads((HERE / "sources.lock.json").read_text())
    entry = lock["suites"][args.suite]
    patch = HERE / lock["vendorPatch"]["path"]
    if sha256(patch) != lock["vendorPatch"]["sha256"]:
        raise RuntimeError("Vendor patch SHA-256 differs")
    os_release = dict(line.split("=", 1) for line in Path("/etc/os-release").read_text().splitlines() if "=" in line)
    if os_release.get("ID") != "debian" or os_release.get("VERSION_CODENAME") != args.suite:
        raise RuntimeError("Builder distro differs from native package target")
    architecture = run(["dpkg", "--print-architecture"], capture=True).strip()
    if architecture not in {"amd64", "arm64"}:
        raise RuntimeError("Only the reviewed architectures are supported")
    work = Path("/build/work")
    work.mkdir(parents=True, exist_ok=False)
    output = args.output
    output.mkdir(parents=True, exist_ok=False)
    for row in entry["sources"]:
        checked_download(row, work)
    dsc = next(work.glob("*.dsc"))
    # Native Debian source metadata is authenticated using Debian's developer
    # keyring in addition to the committed HTTPS source hashes.
    run(["gpgv", "--keyring", "/usr/share/keyrings/debian-keyring.gpg",
         "--keyring", "/usr/share/keyrings/debian-maintainers.gpg",
         "--keyring", "/usr/share/keyrings/debian-archive-keyring.gpg", str(dsc)])
    source = work / "source"
    run(["dpkg-source", "-x", str(dsc), str(source)])

    # Compile a consumer against the unmodified distro headers first. Running
    # this same ELF after replacement detects ordinary API/SONAME regressions.
    flags = run(["pkg-config", "--cflags", "--libs", "libxml-2.0"], capture=True).split()
    legacy = output / "legacy-xml-probe"
    run(["cc", "-O2", "-Wall", "-Wextra", str(HERE / "ordinary-xml-probe.c"), "-o", str(legacy), *flags])
    before_probe = json.loads(run([str(legacy)], capture=True))
    multiarch = run(["dpkg-architecture", "-qDEB_HOST_MULTIARCH"], capture=True).strip()
    library = Path("/usr/lib") / multiarch / lock["soname"]
    original_symbols = exported_symbols(library)
    original_version = run(["dpkg-query", "-W", "-f=${Version}", "libxml2"], capture=True).strip()
    if original_version != entry["sourceVersion"]:
        raise RuntimeError("Distro development package changed; review the source lock")

    run(["patch", "--batch", "--forward", "--fuzz=0", "-p1", "-i", str(patch)], cwd=source)
    # Keep the upstream and native Debian identity honest. The local suffix is
    # deliberately not a false claim of a newer upstream/vendor package.
    changelog = source / "debian/changelog"
    new_entry = (f"libxml2 ({entry['packageVersion']}) {args.suite}; urgency=medium\n\n"
                 "  * Apply the pinned Ubuntu vendor backport for CVE-2026-6653.\n"
                 "    Retain native Debian build options and all AV/media parser features.\n\n"
                 " -- Analyst Lab <build@analyst.invalid>  Wed, 09 Dec 2026 00:00:00 +0000\n\n")
    changelog.write_text(new_entry + changelog.read_text())
    environment = dict(os.environ)
    environment.update({"SOURCE_DATE_EPOCH": str(lock["sourceDateEpoch"]),
                        "DEB_BUILD_PROFILES": "nopython", "DEB_BUILD_OPTIONS": "nocheck parallel=2"})
    # Upstream regression corpora include adversarial inputs. This build uses
    # ordinary XML, legacy consumers and separate application media tests.
    run(["dpkg-buildpackage", "-B", "-us", "-uc", "-j2"], cwd=source, environment=environment)
    package = work / f"libxml2_{entry['packageVersion']}_{architecture}.deb"
    development = work / f"libxml2-dev_{entry['packageVersion']}_{architecture}.deb"
    if not package.is_file() or not development.is_file():
        raise RuntimeError("Expected native binary packages were not produced")
    run(["dpkg", "-i", str(package), str(development)])
    after_probe = json.loads(run([str(legacy)], capture=True))
    patched_headers = work / "patched-header-probe"
    run(["cc", "-O2", "-Wall", "-Wextra", str(HERE / "ordinary-xml-probe.c"), "-o", str(patched_headers), *flags])
    patched_probe = json.loads(run([str(patched_headers)], capture=True))
    layouts_before = before_probe["publicStructLayouts"]
    layouts_after = patched_probe["publicStructLayouts"]
    if any(layouts_before[name]["offsets"] != layouts_after[name]["offsets"] or
           layouts_before[name]["bytes"] > layouts_after[name]["bytes"] for name in layouts_before):
        raise RuntimeError("Existing public structure field offsets changed")
    symbols = exported_symbols(library)
    missing = sorted(set(original_symbols) - set(symbols))
    if missing:
        raise RuntimeError("Existing exported API symbols disappeared")
    dynamic = run(["readelf", "--dynamic", str(library)], capture=True)
    if f"[{lock['soname']}]" not in dynamic:
        raise RuntimeError("Library SONAME changed")
    if before_probe != after_probe or after_probe.get("accepted") is not True:
        raise RuntimeError("Legacy consumer result changed")
    shutil.copyfile(package, output / "libxml2.deb")
    shutil.copyfile(source / "debian/copyright", output / "COPYRIGHT")
    inventory = run(["dpkg-query", "-W", "-f=${Package}\t${Version}\t${Architecture}\n"], capture=True)
    packages = [dict(zip(["name", "version", "architecture"], line.split("\t"))) for line in inventory.splitlines()]
    proof = {"schemaVersion": 1, "kind": "analyst-native-libxml2-backport", "accepted": True,
             "scope": "source-backport-and-ordinary-legacy-consumer", "suite": args.suite,
             "architecture": architecture, "sourceRevision": args.source_revision,
             "nativeSourceVersion": entry["sourceVersion"], "packageVersion": entry["packageVersion"],
             "upstreamVersion": lock["actualUpstreamVersion"], "targetedFixes": lock["targetedFixes"],
             "patchSHA256": sha256(patch), "sourceLockSHA256": sha256(HERE / "sources.lock.json"),
             "buildScriptSHA256": sha256(Path(__file__)), "sources": entry["sources"],
             "sourceDateEpoch": lock["sourceDateEpoch"], "sonameUnchanged": True,
             "legacyConsumer": after_probe, "legacyConsumerBuiltBeforePatch": True,
             "publicStructLayouts": {"before": layouts_before, "after": layouts_after},
             "existingPublicFieldOffsetsUnchanged": True,
             "publicStructSizesUnchanged": layouts_before == layouts_after,
             "fullABICertificationClaimed": False,
             "originalExportedSymbols": len(original_symbols), "patchedExportedSymbols": len(symbols),
             "missingExportedSymbols": missing, "packageSHA256": sha256(output / "libxml2.deb"),
             "librarySHA256": sha256(library), "buildPackages": packages,
             "applicationImagesTested": False, "allOSFindingsClosed": False,
             "independentByteIdenticalRebuildClaimed": False}
    (output / "provenance.json").write_text(json.dumps(proof, indent=2) + "\n")
    (output / "SHA256SUMS").write_text("".join(f"{sha256(output / name)}  {name}\n" for name in
                                             ["libxml2.deb", "legacy-xml-probe", "COPYRIGHT", "provenance.json"]))
    print(json.dumps({key: proof[key] for key in ["accepted", "suite", "architecture", "packageVersion", "packageSHA256", "sonameUnchanged", "missingExportedSymbols"]}))


if __name__ == "__main__":
    main()
