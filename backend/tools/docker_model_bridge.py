"""Optional Docker Desktop bridge to the explicitly shared local Ollama only.

API keeps its literal-loopback endpoint. This process shares that API network
namespace; its target and allowed routes cannot be selected by a caller or env.
Prompts, request metadata, credentials and upstream errors are never logged.
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading
import time

import httpx

UPSTREAM = "http://host.docker.internal:11434"
MAX_BODY = 128 * 1024
MAX_RESPONSE = 2 * 1024 * 1024
TOTAL_SECONDS = 40
SLOTS = threading.BoundedSemaphore(2)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def failure(self, status):
        body = b'{"error":"Local model bridge unavailable"}'
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def relay(self):
        if (self.command, self.path) not in {("GET", "/api/tags"), ("POST", "/api/chat")}:
            self.failure(404)
            return
        if not SLOTS.acquire(blocking=False):
            self.failure(503)
            return
        headers_sent = False
        try:
            if self.headers.get("Transfer-Encoding") or len(self.headers.get_all("Content-Length", [])) > 1:
                self.failure(400)
                return
            size = self.headers.get("Content-Length", "0")
            if not size.isdecimal() or int(size) > MAX_BODY:
                self.failure(413)
                return
            self.connection.settimeout(10)
            body = self.rfile.read(int(size))
            if len(body) != int(size):
                self.failure(400)
                return
            if self.command == "POST":
                try:
                    value = json.loads(body)
                except (ValueError, UnicodeError):
                    self.failure(400)
                    return
                if not isinstance(value, dict):
                    self.failure(400)
                    return
            elif body:
                self.failure(400)
                return
            deadline = time.monotonic() + TOTAL_SECONDS
            with httpx.Client(trust_env=False, follow_redirects=False, timeout=httpx.Timeout(8, connect=3)) as client:
                with client.stream(self.command, UPSTREAM + self.path, content=body,
                                   headers={"Content-Type": "application/json"}) as response:
                    if response.status_code != 200:
                        self.failure(502)
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "application/x-ndjson" if self.command == "POST" else "application/json")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    headers_sent = True
                    total = 0
                    for chunk in response.iter_bytes():
                        total += len(chunk)
                        if total > MAX_RESPONSE or time.monotonic() > deadline:
                            raise TimeoutError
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
            SLOTS.release()

    do_GET = relay
    do_POST = relay
    do_PUT = relay
    do_DELETE = relay
    do_HEAD = relay


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 8

    def handle_error(self, *_args):
        pass


if __name__ == "__main__":
    print("Optional fixed local-model bridge ready on loopback", flush=True)
    Server(("127.0.0.1", 11434), Handler).serve_forever()
