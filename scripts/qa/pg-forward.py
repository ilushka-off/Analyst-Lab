"""Independent loopback relay process so libpq cancellation cannot deadlock the GIL."""
import contextlib
import json
import select
import socket
import socketserver
import sys


class Relay(socketserver.BaseRequestHandler):
    def handle(self):
        upstream = socket.create_connection(self.server.target, timeout=5)
        try:
            while True:
                ready, _, _ = select.select([self.request, upstream], [], [], 1)
                for incoming in ready:
                    data = incoming.recv(65536)
                    if not data:
                        return
                    (upstream if incoming is self.request else self.request).sendall(data)
        finally:
            with contextlib.suppress(OSError):
                upstream.shutdown(socket.SHUT_RDWR)
            upstream.close()


class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = False


if __name__ == "__main__":
    # IP is trusted inspected container metadata, not a hardcoded stage address.
    with Server(("127.0.0.1", 0), Relay) as server:
        server.target = (sys.argv[1], 5432)
        print(json.dumps({"port": server.server_address[1]}), flush=True)
        server.serve_forever()
