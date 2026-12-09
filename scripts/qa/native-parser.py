"""Bounded offline acceptance of libxml2 overlays on exact cached image IDs.

Run only after the parent agent's QA_GO. No pulls, live data mounts, host ports,
application credentials, external networks or antivirus downloads are used.
Candidate images are retained for the separate full application QA lane.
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
import uuid
import zipfile

OWNER_LABEL = "com.analyst-lab.dependency-qa.owner"
ARTIFACT_FILES = {"libxml2.deb", "legacy-xml-probe", "COPYRIGHT", "provenance.json", "SHA256SUMS"}


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def command(args, *, timeout=120, env=None):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout, env=env)
    if result.returncode:
        raise RuntimeError(f"Command failed ({result.returncode}): {args[0:3]}\n{result.stdout[-12000:]}\n{result.stderr[-12000:]}")
    return result.stdout.strip()


def artifact(path, suite):
    for name in ARTIFACT_FILES:
        if not (path / name).is_file() or (path / name).is_symlink():
            raise RuntimeError("Missing or symlinked public artifact: " + name)
    rows = (path / "SHA256SUMS").read_text().splitlines()
    expected = ARTIFACT_FILES - {"SHA256SUMS"}
    actual = set()
    for line in rows:
        match = re.fullmatch(r"([a-f0-9]{64})  ([A-Za-z0-9.-]+)", line)
        if not match or match[2] not in expected or match[2] in actual or sha256(path / match[2]) != match[1]:
            raise RuntimeError("Artifact checksum manifest refused")
        actual.add(match[2])
    if actual != expected:
        raise RuntimeError("Artifact checksum manifest is incomplete")
    proof = json.loads((path / "provenance.json").read_text())
    if (proof.get("accepted") is not True or proof.get("suite") != suite or
            proof.get("targetedFixes") != ["CVE-2026-6653"] or
            proof.get("existingPublicFieldOffsetsUnchanged") is not True or
            proof.get("sonameUnchanged") is not True or proof.get("missingExportedSymbols") or
            proof.get("fullABICertificationClaimed") is not False or
            proof.get("packageSHA256") != sha256(path / "libxml2.deb")):
        raise RuntimeError("Artifact source/ordinary ABI proof refused")
    return proof


def fixtures(path):
    path.mkdir()
    marker = "AnalystLabOrdinaryAcceptanceMarker"
    (path / "ordinary.ndb").write_text("AnalystLabOrdinaryFixture:0:*:" + marker.encode().hex() + "\n")
    for name, text in [("clean.docx", "Ordinary lesson text"), ("marked.docx", marker)]:
        with zipfile.ZipFile(path / name, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
            archive.writestr("_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
            archive.writestr("word/document.xml", '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>' + text + '</w:t></w:r></w:p></w:body></w:document>')
    (path / "ordinary.sql").write_text(r"""
\set ON_ERROR_STOP on
SELECT json_build_object(
  'xmlWellFormed', xml_is_well_formed_document('<lesson><title>Analyst Lab</title></lesson>'),
  'xmlTableTitle', (SELECT title FROM XMLTABLE('/lesson' PASSING XMLPARSE(DOCUMENT '<lesson><title>Analyst Lab</title></lesson>') COLUMNS title text PATH 'title')),
  'xmlRoundTrip', XMLSERIALIZE(DOCUMENT XMLPARSE(DOCUMENT '<lesson>Ordinary XML</lesson>') AS text));
""")
    pg = """#!/bin/sh
set -eu
initdb -D /scratch/pg -A trust >/scratch/init.log
pg_ctl -D /scratch/pg -l /scratch/postgres.log -o "-c listen_addresses='' -c unix_socket_directories=/scratch" -w start >/scratch/start.log
pid=$(head -n 1 /scratch/pg/postmaster.pid)
grep libxml2 /proc/"$pid"/maps
awk '/libxml2/ {print $NF}' /proc/"$pid"/maps | sort -u | xargs sha256sum
psql -h /scratch -U postgres -d postgres -At -f /qa/ordinary.sql
pg_ctl -D /scratch/pg -m fast -w stop >/scratch/stop.log
"""
    (path / "postgres.sh").write_text(pg)
    (path / "clamav.sh").write_text("""#!/bin/sh
set -eu
LD_DEBUG=libs clamscan --database=/qa/ordinary.ndb --no-summary /qa/clean.docx >/scratch/clean.log 2>/scratch/loader.log
grep 'calling init:.*libxml2' /scratch/loader.log
sed -n 's/^.*calling init: //p' /scratch/loader.log | grep '^/.*libxml2' | xargs sha256sum
cat /scratch/clean.log
set +e
clamscan --database=/qa/ordinary.ndb --no-summary /qa/marked.docx >/scratch/marked.log 2>/scratch/marked-error.log
status=$?
set -e
test "$status" = 1
grep 'AnalystLabOrdinaryFixture.*FOUND' /scratch/marked.log
printf '%s\n' 'CLAMAV_ORDINARY_DOCX_ACCEPTED'
""")
    (path / "media.sh").write_text("""#!/bin/sh
set -eu
LD_DEBUG=libs /usr/bin/ffprobe -version >/scratch/version.log 2>/scratch/loader.log
grep 'calling init:.*libxml2' /scratch/loader.log
sed -n 's/^.*calling init: //p' /scratch/loader.log | grep '^/.*libxml2' | xargs sha256sum
/usr/local/bin/analyst-ffmpeg -v error -f lavfi -i testsrc2=size=128x72:rate=5 -t 0.6 -c:v libx264 -pix_fmt yuv420p -threads 1 /scratch/source.mp4
/usr/bin/ffprobe -v error -show_entries stream=codec_name,width,height -of json /scratch/source.mp4
/usr/local/bin/analyst-ffmpeg -v error -i /scratch/source.mp4 -c:v libx264 -threads 1 -f hls -hls_time 1 -hls_list_size 0 /scratch/lesson.m3u8
test -s /scratch/lesson.m3u8 && test -s /scratch/lesson0.ts
/usr/bin/ffprobe -v error -show_entries stream=codec_name -of json /scratch/lesson.m3u8
printf '%s\n' 'FFMPEG_ORDINARY_HLS_ACCEPTED'
""")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for role in ["backend", "postgres", "clamav", "gateway"]:
        parser.add_argument("--" + role + "-base-id", required=True)
    parser.add_argument("--bookworm-artifacts", type=Path, required=True)
    parser.add_argument("--trixie-artifacts", type=Path, required=True)
    parser.add_argument("--installer", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--execute", action="store_true", help="Requires prior QA_GO; default only validates public inputs")
    args = parser.parse_args()
    proofs = {suite: artifact(getattr(args, suite + "_artifacts"), suite) for suite in ["bookworm", "trixie"]}
    if proofs["bookworm"]["sourceRevision"] != proofs["trixie"]["sourceRevision"]:
        raise RuntimeError("Mixed source revisions refused")
    bases = {role: getattr(args, role + "_base_id") for role in ["backend", "postgres", "clamav", "gateway"]}
    if not all(re.fullmatch(r"sha256:[a-f0-9]{64}", value) for value in bases.values()):
        raise RuntimeError("Only exact immutable local image IDs are accepted")
    if not args.installer.is_file() or args.installer.is_symlink():
        raise RuntimeError("Installer source refused")
    if not args.execute:
        print(json.dumps({"publicInputsValid": True, "executed": False, "sourceRevision": proofs["trixie"]["sourceRevision"], "bases": bases}))
        return
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    run_id = "parser-" + uuid.uuid4().hex[:12]
    manifest = {"schemaVersion": 1, "runId": run_id, "sourceRevision": proofs["trixie"]["sourceRevision"],
                "installerSHA256": sha256(args.installer),
                "allOSFindingsClosed": False, "productionAntivirusFreshnessClaimed": False,
                "scope": "offline-candidate-overlay-ordinary-consumers", "candidates": {}, "accepted": False}
    owned_names = []
    public = output / "fixtures"
    fixtures(public)
    try:
        for role, base_id in bases.items():
            suite = "bookworm" if role == "postgres" else "trixie"
            proof = proofs[suite]
            base = json.loads(command(["docker", "image", "inspect", base_id]))[0]
            if base["Id"] != base_id or base["Os"] != "linux" or base["Architecture"] != proof["architecture"]:
                raise RuntimeError("Cached image architecture/identity differs from artifact")
            context = output / (role + "-build")
            context.mkdir()
            (context / "artifact").mkdir()
            for name in ARTIFACT_FILES:
                shutil.copyfile(getattr(args, suite + "_artifacts") / name, context / "artifact" / name)
            shutil.copyfile(args.installer, context / "install.sh")
            user = base.get("Config", {}).get("User") or "root"
            if not re.fullmatch(r"[A-Za-z0-9_:-]+", user):
                raise RuntimeError("Unexpected native runtime user")
            (context / "Dockerfile").write_text(f"""FROM {base_id}
USER root
LABEL {OWNER_LABEL}="{run_id}" com.docker.compose.project="" com.docker.compose.service=""
COPY artifact /opt/analyst-parser
COPY install.sh /opt/install.sh
RUN sh /opt/install.sh /opt/analyst-parser {suite} && rm -rf /opt/analyst-parser /opt/install.sh
USER {user}
""")
            image_tag = f"analyst-dependency-candidate:{run_id}-{role}"
            build_environment = dict(os.environ, DOCKER_BUILDKIT="0")
            build_log = command(["docker", "build", "--pull=false", "--network=none", "--tag", image_tag, str(context)], timeout=180, env=build_environment)
            (output / (role + "-build.log")).write_text(build_log + "\n")
            candidate = json.loads(command(["docker", "image", "inspect", image_tag]))[0]
            image_id = candidate["Id"]
            config = candidate["Config"]
            if config.get("Entrypoint") != base["Config"].get("Entrypoint") or config.get("Cmd") != base["Config"].get("Cmd"):
                raise RuntimeError("Native entrypoint or command changed")
            role_proof = {"baseImageID": base_id, "candidateImageID": image_id, "candidateTag": image_tag,
                          "suite": suite, "architecture": proof["architecture"], "packageSHA256": proof["packageSHA256"],
                          "provenanceSHA256": sha256(context / "artifact/provenance.json"), "expectedLibrarySHA256": proof["librarySHA256"]}
            manifest["candidates"][role] = role_proof

            def container(suffix, entrypoint, arguments, *, user=None, timeout=120):
                name = run_id + "-" + role + "-" + suffix
                owned_names.append(name)
                cmd = ["docker", "run", "--rm", "--name", name, "--label", OWNER_LABEL + "=" + run_id,
                       "--label", "com.docker.compose.project=", "--label", "com.docker.compose.service=",
                       "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
                       "--cpus=1", "--memory=512m", "--pids-limit=96", "--tmpfs", "/scratch:rw,noexec,nosuid,size=256m,mode=1777",
                       "--tmpfs", "/tmp:rw,noexec,nosuid,size=8m,mode=1777", "--mount", f"type=bind,source={public},target=/qa,readonly"]
                for destination in config.get("Volumes") or {}:
                    if destination in {"/scratch", "/tmp", "/qa"}:
                        raise RuntimeError("Native image volume conflicts with isolated QA paths")
                    cmd += ["--tmpfs", destination + ":rw,noexec,nosuid,size=1m,mode=1777"]
                if user:
                    cmd += ["--user", user]
                cmd += ["--entrypoint", entrypoint, image_id, *arguments]
                result = command(cmd, timeout=timeout)
                (output / (role + "-" + suffix + ".log")).write_text(result + "\n")
                return result

            inventory = container("inventory", "/bin/sh", ["-ceu", "dpkg-query -W -f='${Package} ${Version} ${Architecture}\\n' libxml2; LD_DEBUG=libs /usr/local/bin/analyst-xml-probe 2>/scratch/probe-loader; grep 'calling init:.*libxml2' /scratch/probe-loader; sed -n 's/^.*calling init: //p' /scratch/probe-loader | grep '^/.*libxml2' | xargs sha256sum; sha256sum /usr/lib/*/libxml2.so.2"])
            if proof["packageVersion"] not in inventory or proof["librarySHA256"] not in inventory:
                raise RuntimeError("Runtime library identity differs from accepted package")
            role_proof["installedPackageAndLibraryIdentityVerified"] = True
            if role == "postgres":
                result = container("ordinary-xml", "/bin/sh", ["/qa/postgres.sh"], user="postgres")
                if '"xmlWellFormed" : true' not in result or '"xmlTableTitle" : "Analyst Lab"' not in result or proof["librarySHA256"] not in result:
                    raise RuntimeError("Ordinary PostgreSQL XML/loaded-library result differs")
                role_proof["postgresXMLAndLoadedLibrary"] = True
            elif role == "clamav":
                result = container("ordinary-docx", "/bin/sh", ["/qa/clamav.sh"])
                if "CLAMAV_ORDINARY_DOCX_ACCEPTED" not in result or proof["librarySHA256"] not in result:
                    raise RuntimeError("Ordinary ClamAV document check differs")
                role_proof["ordinaryDOCXCleanAndCustomSignatureDetection"] = True
                role_proof["loadedLibraryVerified"] = True
                role_proof["trustedProductionSignatureDatabaseTested"] = False
            elif role == "backend":
                result = container("ordinary-hls", "/bin/sh", ["/qa/media.sh"])
                if "FFMPEG_ORDINARY_HLS_ACCEPTED" not in result or proof["librarySHA256"] not in result:
                    raise RuntimeError("Ordinary FFmpeg MP4/HLS result differs")
                role_proof["ordinaryH264MP4ToHLS"] = True
                role_proof["loadedLibraryVerified"] = True
                role_proof["sharedImageRoles"] = ["api", "media-worker", "model-relay"]
            else:
                role_proof["gatewayLegacyXMLAndLoadedLibrary"] = True
        manifest["accepted"] = True
    finally:
        for name in owned_names:
            found = subprocess.run(["docker", "container", "inspect", "--format", '{{index .Config.Labels "' + OWNER_LABEL + '"}}', name], capture_output=True, text=True, timeout=15)
            if found.returncode == 0 and found.stdout.strip() == run_id:
                subprocess.run(["docker", "container", "rm", "--force", name], check=True, capture_output=True, timeout=30)
        manifest["evidenceFiles"] = {p.name: sha256(p) for p in output.glob("*.log")}
        (output / "candidate-evidence.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
