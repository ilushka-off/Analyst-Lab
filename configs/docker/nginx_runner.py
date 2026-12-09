"""Send only allowlisted nginx JSON to the container logging driver."""
import os
import signal
import subprocess
import sys

from runtime_logs import minimal_environment, safe_proxy_line


def main():
    child = subprocess.Popen(
        ["nginx", "-p", "/srv/analyst/nginx/", "-c", "nginx.conf", "-g", "daemon off;"],
        env=minimal_environment(os.environ), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    )
    stopping = False

    def stop(*_args):
        nonlocal stopping
        stopping = True
        if child.poll() is None:
            child.terminate()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        while data := child.stdout.readline(65536):
            if len(data) == 65536 and not data.endswith(b"\n"):
                while data and not data.endswith(b"\n"):
                    data = child.stdout.readline(65536)
                data = b"oversized proxy output omitted\n"
            sys.stdout.buffer.write(safe_proxy_line(data))
            sys.stdout.buffer.flush()
    finally:
        expected_stop = stopping
        stop()
        child.stdout.close()
        try:
            status = child.wait(15)
        except subprocess.TimeoutExpired:
            child.kill()
            status = child.wait()
    return 0 if expected_stop else status


if __name__ == "__main__":
    raise SystemExit(main())
