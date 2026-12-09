"""Two fixed relays keep the stage API on internal networks.

The loopback relay shares the API namespace; the gateway alone has host egress.
No caller or environment variable can select an upstream, route or bind address.
"""
from __future__ import annotations

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading
import time

import httpx

POLICIES = {
    "loopback": (("127.0.0.1", 11434), "http://model-gateway:11435"),
    "gateway": (("0.0.0.0", 11435), "http://host.docker.internal:11434"),
}
MAX_BODY = 128 * 1024
MAX_RESPONSE = 2 * 1024 * 1024
TOTAL_SECONDS = 40


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "AnalystLocalModel"
    sys_version = ""

    def setup(self):
        self.request.settimeout(10)
        super().setup()

    def log_message(self, *_args):
        pass

    def failure(self, status):
        body = b'{"error":"Local model bridge unavailable"}'
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)
        self.close_connection = True

    def relay(self):
        if (self.command, self.path) not in {("GET", "/api/tags"), ("POST", "/api/chat")}:
            self.failure(404)
            return
        if not self.server.inference_slots.acquire(blocking=False):
            self.failure(503)
            return
        headers_sent = False
        try:
            lengths = self.headers.get_all("Content-Length", [])
            if self.headers.get_all("Transfer-Encoding") or len(lengths) > 1:
                self.failure(400)
                return
            size = lengths[0] if lengths else "0"
            if not size.isascii() or not size.isdigit() or int(size) > MAX_BODY:
                self.failure(413)
                return
            if self.command == "POST" and self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower() != "application/json":
                self.failure(415)
                return
            body = self.rfile.read(int(size))
            if len(body) != int(size):
                self.failure(400)
                return
            if self.command == "POST":
                try:
                    value = json.loads(body, parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
                except (ValueError, UnicodeError, RecursionError):
                    self.failure(400)
                    return
                if not isinstance(value, dict):
                    self.failure(400)
                    return
            elif body:
                self.failure(400)
                return
            deadline = time.monotonic() + TOTAL_SECONDS
            # A fresh client and explicit header allowlist prevent credential,
            # proxy-env, redirect or trace propagation to the host model.
            with httpx.Client(trust_env=False, follow_redirects=False, timeout=httpx.Timeout(8, connect=3)) as client:
                with client.stream(self.command, self.server.upstream + self.path, content=body,
                                   headers={"Content-Type": "application/json", "Accept-Encoding": "identity"}) as response:
                    if response.status_code != 200 or response.headers.get("Content-Encoding", "identity").lower() not in {"", "identity"}:
                        self.failure(502)
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "application/x-ndjson" if self.command == "POST" else "application/json")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    headers_sent = True
                    total = 0
                    for chunk in response.iter_raw(chunk_size=16384):
                        total += len(chunk)
                        if total > MAX_RESPONSE or time.monotonic() > deadline:
                            raise TimeoutError()
                        if chunk:
                            self.wfile.write(f"{len(chunk):X}\r\n".encode() + chunk + b"\r\n")
                            self.wfile.flush()
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
        except Exception:
            if not headers_sent:
                try:
                    self.failure(502)
                except OSError:
                    pass
        finally:
            self.close_connection = True
            self.server.inference_slots.release()

    do_GET = relay
    do_POST = relay
    do_PUT = relay
    do_PATCH = relay
    do_DELETE = relay
    do_HEAD = relay
    do_OPTIONS = relay
    do_TRACE = relay
    do_CONNECT = relay


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 8
    allow_reuse_address = True

    def __init__(self, address, mode):
        self.upstream = POLICIES[mode][1]
        self.inference_slots = threading.BoundedSemaphore(2)
        self.connection_slots = threading.BoundedSemaphore(8)
        super().__init__(address, Handler)

    def process_request(self, request, client_address):
        if not self.connection_slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.connection_slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.connection_slots.release()

    def handle_error(self, *_args):
        pass


def main():
    parser = argparse.ArgumentParser(description="Fixed stage local-model relay")
    parser.add_argument("--mode", required=True, choices=tuple(POLICIES))
    args = parser.parse_args()
    print("Stage fixed local-model relay ready", flush=True)
    Server(POLICIES[args.mode][0], args.mode).serve_forever()


if __name__ == "__main__":
    main()
