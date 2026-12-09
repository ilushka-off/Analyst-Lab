"""Fresh private PostgreSQL/clamd services for the bounded full candidate QA lane."""
from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import shlex
import subprocess
import sys
import time
import uuid

LABEL = "com.analyst-lab.native-services.owner"
ACTIVE_REGISTRY = None


def command(args, timeout=60):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f"Command failed {args[:3]}: {result.stderr[-4000:]}")
    return result.stdout.strip()


def inspect(kind, value):
    return json.loads(command(["docker", kind, "inspect", value]))[0]


def memory_guard():
    import psutil
    memory = psutil.virtual_memory().available
    if memory < 2 * 1024 ** 3 or shutil.disk_usage("/private/tmp").free < 13 * 1024 ** 3:
        raise RuntimeError("Fresh service start requires 2 GiB available RAM and 13 GiB disk")
    return memory


def save(path, registry):
    temporary = path.with_suffix(".next")
    temporary.write_text(json.dumps(registry, indent=2) + "\n")
    temporary.chmod(0o600)
    temporary.replace(path)


def cleanup(path):
    registry = json.loads(path.read_text())
    owner = registry["owner"]
    for role, value in reversed(list(registry["containers"].items())):
        result = subprocess.run(["docker", "container", "inspect", value], capture_output=True, text=True, timeout=15)
        if result.returncode == 0:
            data = json.loads(result.stdout)[0]
            if data["Config"].get("Labels", {}).get(LABEL) != owner:
                raise RuntimeError("Container cleanup ownership differs")
            command(["docker", "container", "rm", "--force", value])
    for value in registry.get("volumes", {}).values():
        data = inspect("volume", value)
        if data.get("Labels", {}).get(LABEL) != owner:
            raise RuntimeError("Volume cleanup ownership differs")
        command(["docker", "volume", "rm", value])
    if registry.get("networkID"):
        data = inspect("network", registry["networkID"])
        if data.get("Labels", {}).get(LABEL) != owner:
            raise RuntimeError("Network cleanup ownership differs")
        command(["docker", "network", "rm", registry["networkID"]])
    registry["cleaned"] = True
    save(path, registry)


def main():
    global ACTIVE_REGISTRY
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["prepare", "cleanup", "watch-storage"])
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--candidate-evidence", type=Path)
    parser.add_argument("--source-av-container")
    parser.add_argument("--source-project")
    parser.add_argument("--source-working-directory")
    parser.add_argument("--clamd-config", type=Path)
    parser.add_argument("--execute", action="store_true")
    args = parser.parse_args()
    if not args.execute:
        raise RuntimeError("Explicit --execute and prior resource approval are required")
    directory = args.directory.resolve()
    registry_path = directory / "native-services.json"
    if args.action == "watch-storage":
        registry = json.loads(registry_path.read_text())
        pg = registry["containers"]["postgres"]
        deadline = time.monotonic() + 1200
        high_water = 0
        while time.monotonic() < deadline:
            data = inspect("container", pg)
            if data["Config"].get("Labels", {}).get(LABEL) != registry["owner"]:
                raise RuntimeError("Storage guard container ownership differs")
            if not data["State"]["Running"]:
                break
            kib = int(command(["docker", "exec", pg, "du", "-sk", "/scratch"]).split()[0])
            high_water = max(high_water, kib)
            (directory / "pg-storage-guard.json").write_text(json.dumps({"highWaterKiB": high_water, "budgetKiB": 512 * 1024, "observedKiB": kib}) + "\n")
            if kib > 512 * 1024:
                command(["docker", "stop", "--time", "15", pg])
                raise RuntimeError("Owned candidate PG exceeded 512 MiB disk budget; only it was stopped")
            time.sleep(5)
        print(json.dumps({"highWaterKiB": high_water, "budgetKiB": 512 * 1024}))
        return
    if args.action == "cleanup":
        cleanup(registry_path)
        print(json.dumps({"cleaned": True, "directory": str(directory)}))
        return
    if not all([args.candidate_evidence, args.source_av_container, args.source_project,
                args.source_working_directory, args.clamd_config]):
        raise RuntimeError("Explicit candidate/source ownership/config inputs are required")
    memory_before = memory_guard()
    evidence = json.loads(args.candidate_evidence.read_text())
    if evidence.get("accepted") is not True:
        raise RuntimeError("Ordinary candidate evidence not accepted")
    images = {role: evidence["candidates"][role]["candidateImageID"] for role in ["postgres", "clamav", "backend"]}
    for image in images.values():
        if not re.fullmatch(r"sha256:[a-f0-9]{64}", image) or inspect("image", image)["Id"] != image:
            raise RuntimeError("Exact cached candidate image required")
    source = inspect("container", args.source_av_container)
    labels = source["Config"].get("Labels", {})
    if (source["Id"] != args.source_av_container or not source["State"]["Running"] or
            labels.get("com.docker.compose.project") != args.source_project or
            labels.get("com.docker.compose.service") != "clamav" or
            labels.get("com.docker.compose.project.working_dir") != args.source_working_directory):
        raise RuntimeError("Read-only signature source ownership differs")
    directory.mkdir(mode=0o700, parents=True, exist_ok=False)
    owner = "native-" + uuid.uuid4().hex[:12]
    registry = {"schemaVersion": 1, "owner": owner, "directory": str(directory), "images": images,
                "network": owner, "containers": {}, "volumes": {}, "sourceAVContainerID": source["Id"],
                "availableRAMBefore": memory_before, "signatureSourceWritable": False, "accepted": False}
    save(registry_path, registry)
    ACTIVE_REGISTRY = registry_path
    print(json.dumps({"directory": str(directory), "owner": owner}), flush=True)
    databases = directory / "signatures"
    databases.mkdir(mode=0o755)
    inventory = command(["docker", "exec", source["Id"], "/bin/sh", "-ceu", """
for stem in main daily bytecode; do
  chosen=
  for suffix in cvd cld; do
    file=/var/lib/clamav/$stem.$suffix
    if [ -f "$file" ] && [ ! -L "$file" ]; then chosen=$file; break; fi
  done
  test -n "$chosen"
  stat -c '%n %s %Y' "$chosen"
done
"""])
    rows = []
    for line in inventory.splitlines():
        name, size, modified = line.split()
        if not re.fullmatch(r"/var/lib/clamav/(main|daily|bytecode)\.(cvd|cld)", name):
            raise RuntimeError("Signature snapshot path refused")
        rows.append((name, int(size), int(modified)))
    if len(rows) != 3 or sum(size for _, size, _ in rows) > 512 * 1024 ** 2:
        raise RuntimeError("Signature snapshot exceeds the bounded inventory")
    registry["signatureFiles"] = []
    for name, size, modified in rows:
        destination = databases / Path(name).name
        command(["docker", "cp", source["Id"] + ":" + name, str(destination)])
        if destination.is_symlink() or destination.stat().st_size != size:
            raise RuntimeError("Signature snapshot changed during copy")
        destination.chmod(0o644)
        os.utime(destination, (modified, modified))
        registry["signatureFiles"].append({"name": destination.name, "bytes": size, "mtime": modified,
                                           "sha256": hashlib.sha256(destination.read_bytes()).hexdigest()})
    configuration = args.clamd_config.read_text()
    configuration = re.sub(r"^LocalSocket .*$", "LocalSocket /tmp/clamd-native.sock", configuration, flags=re.M)
    configuration += "\nPidFile /tmp/clamd-native.pid\n"
    config = directory / "clamd.conf"
    config.write_text(configuration)
    config.chmod(0o644)
    verify = command(["docker", "run", "--rm", "--pull=never", "--network=none", "--read-only",
                      "--memory=128m", "--cpus=1", "--pids-limit=32", "--cap-drop=ALL",
                      "--security-opt=no-new-privileges", "--tmpfs", "/var/lib/clamav:rw,noexec,nosuid,size=1m",
                      "--mount", f"type=bind,source={databases},target=/qa,readonly", "--entrypoint", "/bin/sh", images["clamav"],
                      "-ceu", "for file in /qa/*; do sigtool --info \"$file\"; done"], timeout=120)
    if verify.count("Verification OK") != 3:
        raise RuntimeError("All three signed database archives must verify")
    (directory / "signature-verification.log").write_text(verify + "\n")
    registry["signatureVerificationSHA256"] = hashlib.sha256((verify + "\n").encode()).hexdigest()
    save(registry_path, registry)
    memory_guard()
    registry["networkID"] = command(["docker", "network", "create", "--internal", "--label", LABEL + "=" + owner, owner])
    save(registry_path, registry)
    network = inspect("network", registry["networkID"])
    if network.get("Internal") is not True or network.get("Labels", {}).get(LABEL) != owner:
        raise RuntimeError("Private network ownership differs")
    subnets = [ipaddress.ip_network(row["Subnet"], strict=True) for row in network["IPAM"]["Config"]]
    if len(subnets) != 1 or subnets[0].version != 4 or not subnets[0].is_private:
        raise RuntimeError("Expected one owned private IPv4 subnet")
    hba_rule = f'host sameuser "/^qa_dep_[0-9a-f]{{16}}$" {subnets[0]} scram-sha-256'
    registry["postgresHBA"] = {"subnet": str(subnets[0]), "database": "sameuser",
                               "rolePattern": "^qa_dep_[0-9a-f]{16}$", "method": "scram-sha-256"}
    save(registry_path, registry)
    volume = owner + "-postgres-data"
    command(["docker", "volume", "create", "--label", LABEL + "=" + owner, volume])
    if inspect("volume", volume).get("Labels", {}).get(LABEL) != owner:
        raise RuntimeError("New volume ownership differs before initialization")
    registry["volumes"]["postgresData"] = volume
    registry["postgresStorageBudgetBytes"] = 512 * 1024 ** 2
    save(registry_path, registry)
    init = ["docker", "run", "--rm", "--pull=never", "--network=none", "--read-only",
            "--label", LABEL + "=" + owner, "--label", "com.docker.compose.project=", "--label", "com.docker.compose.service=",
            "--memory=64m", "--cpus=1", "--pids-limit=32", "--cap-drop=ALL", "--cap-add=CHOWN",
            "--security-opt=no-new-privileges", "--user", "root", "--mount", f"type=volume,source={volume},target=/qa-pgdata"]
    for destination in inspect("image", images["postgres"])["Config"].get("Volumes") or {}:
        init += ["--tmpfs", destination + ":rw,noexec,nosuid,size=1m"]
    command(init + ["--entrypoint", "/bin/sh", images["postgres"], "-ceu", "chmod 700 /qa-pgdata; chown postgres:postgres /qa-pgdata"])
    for role in ["postgres", "clamav"]:
        image = images[role]
        native = inspect("image", image)["Config"]
        cmd = ["docker", "create", "--name", owner + "-" + role, "--label", LABEL + "=" + owner,
               "--label", "com.docker.compose.project=", "--label", "com.docker.compose.service=", "--pull=never",
               "--network", owner, "--network-alias", "qa-" + role, "--read-only", "--cap-drop=ALL",
               "--security-opt=no-new-privileges", "--cpus=1", "--memory=" + ("384m" if role == "postgres" else "1536m"),
               "--memory-swap=" + ("384m" if role == "postgres" else "1536m"), "--pids-limit=96",
               "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m,mode=1777"]
        for path in native.get("Volumes") or {}:
            if path != "/var/lib/clamav":
                cmd += ["--tmpfs", path + ":rw,noexec,nosuid,size=1m,mode=1777"]
        if role == "postgres":
            cmd += ["--user", "postgres", "--mount", f"type=volume,source={volume},target=/scratch",
                    "--tmpfs", "/var/run/postgresql:rw,noexec,nosuid,size=1m,mode=1777",
                    "--entrypoint", "/bin/sh", image, "-ceu", f"if [ ! -s /scratch/pg/PG_VERSION ]; then initdb -D /scratch/pg -A trust >/scratch/init.log; printf '%s\\n' {shlex.quote(hba_rule)} >>/scratch/pg/pg_hba.conf; fi; exec postgres -D /scratch/pg -c listen_addresses=0.0.0.0 -c shared_buffers=32MB -c max_connections=30 -c unix_socket_directories=/var/run/postgresql -c max_wal_size=64MB -c min_wal_size=32MB -c checkpoint_timeout=60s"]
        else:
            cmd += ["--user", "clamav", "--mount", f"type=bind,source={databases},target=/var/lib/clamav,readonly",
                    "--mount", f"type=bind,source={config},target=/qa-clamd.conf,readonly",
                    "--entrypoint", "clamd", image, "--config-file=/qa-clamd.conf"]
        registry["containers"][role] = command(cmd)
        save(registry_path, registry)
        command(["docker", "start", registry["containers"][role]])
        print(json.dumps({"started": role, "containerID": registry["containers"][role]}), flush=True)
        deadline = time.monotonic() + 180
        while True:
            memory_guard()
            probe = (["pg_isready", "-h", "127.0.0.1", "-U", "postgres"] if role == "postgres"
                     else ["clamdscan", "--config-file=/qa-clamd.conf", "--ping=1"])
            result = subprocess.run(["docker", "exec", registry["containers"][role], *probe], capture_output=True, text=True, timeout=10)
            if result.returncode == 0:
                break
            state = inspect("container", registry["containers"][role])["State"]
            if not state["Running"] or time.monotonic() > deadline:
                raise RuntimeError("Fresh service failed readiness: " + role + " " + str(state))
            time.sleep(2)
    registry["adminRole"] = "postgres"
    registry["availableRAMAfter"] = memory_guard()
    registry["accepted"] = True
    save(registry_path, registry)
    print(json.dumps(registry, indent=2), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        if ACTIVE_REGISTRY is not None:
            cleanup(ACTIVE_REGISTRY)
        raise
