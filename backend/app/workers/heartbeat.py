"""Optional worker liveness file, private and separate from durable job leases."""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import stat
import threading
import time
import uuid


class WorkerHeartbeat:
    def __init__(self, path=None):
        self.path = Path(path) if path else None
        self.lock = threading.Lock()
        self.pid = os.getpid()
        self.process_started = None
        if self.path is not None:
            if not self.path.is_absolute():
                raise ValueError("Worker heartbeat path must be absolute")
            import psutil
            self.process_started = psutil.Process(self.pid).create_time()

    @classmethod
    def from_env(cls):
        return cls(os.environ.get("ANALYST_WORKER_HEARTBEAT_PATH"))

    def beat(self):
        if self.path is None:
            return False
        # Operator-owned tmpfs already exists. Never create arbitrary parent dirs.
        temporary = self.path.with_name("." + self.path.name + "." + uuid.uuid4().hex)
        with self.lock:
            try:
                descriptor = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
                with os.fdopen(descriptor, "w") as output:
                    json.dump({"pid": self.pid, "process_started": self.process_started, "monotonic": time.monotonic()}, output, separators=(",", ":"), allow_nan=False)
                temporary.replace(self.path)
                return True
            except OSError:
                # A diagnostic write must never weaken job fencing or publication.
                return False
            finally:
                try:
                    temporary.unlink(missing_ok=True)
                except OSError:
                    pass


def healthy(path, max_age=90):
    if not 1 <= max_age <= 300:
        return False
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, "rb") as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_size > 512:
                return False
            value = json.loads(source.read(513))
        if not isinstance(value, dict) or set(value) != {"pid", "process_started", "monotonic"}:
            return False
        if type(value["pid"]) is not int or value["pid"] <= 0:
            return False
        for name in ("process_started", "monotonic"):
            if type(value[name]) not in {int, float} or not math.isfinite(value[name]):
                return False
        age = time.monotonic() - value["monotonic"]
        if not 0 <= age <= max_age:
            return False
        import psutil
        process = psutil.Process(value["pid"])
        return (process.is_running() and process.status() != psutil.STATUS_ZOMBIE
                and process.create_time() == value["process_started"]
                and process.uids().real == info.st_uid)
    except (OSError, ValueError, TypeError, KeyError):
        return False
    except Exception:
        # psutil process lookup/permission failures have one closed result.
        return False


def main():
    parser = argparse.ArgumentParser(description="Check private worker liveness only")
    parser.add_argument("--path", required=True)
    parser.add_argument("--max-age", type=int, default=90)
    args = parser.parse_args()
    return 0 if healthy(args.path, args.max_age) else 1


if __name__ == "__main__":
    raise SystemExit(main())
