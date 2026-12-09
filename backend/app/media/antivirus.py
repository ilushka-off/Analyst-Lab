"""Bounded ClamAV INSTREAM client: no paths or storage credentials leave worker."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
import re
import socket
import struct
import time


class ScanUnavailable(Exception):
    def __init__(self, code="scan_unavailable"):
        super().__init__(code)
        self.code = code


class Infected(Exception):
    def __init__(self, code="malware"):
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class ScanResult:
    engine: str
    database_version: int
    scanned_at: int


def _socket(settings):
    if settings.clamd_socket:
        connection=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
        address=settings.clamd_socket
    elif settings.clamd_host:
        connection=socket.socket(socket.AF_INET,socket.SOCK_STREAM)
        address=(settings.clamd_host,settings.clamd_port)
    else:
        raise ScanUnavailable()
    connection.settimeout(10)
    try:
        connection.connect(address)
        return connection
    except Exception:
        connection.close()
        raise ScanUnavailable() from None


def _response(connection, maximum=4096, *, deadline=None):
    response=bytearray()
    deadline=time.monotonic()+10 if deadline is None else deadline
    while True:
        remaining=deadline-time.monotonic()
        if remaining<=0:
            raise ScanUnavailable()
        connection.settimeout(min(60,remaining))
        chunk=connection.recv(min(1024,maximum+1-len(response)))
        if not chunk:
            raise ScanUnavailable()
        response.extend(chunk)
        if len(response)>maximum:
            raise ScanUnavailable()
        if b"\0" in chunk:
            if response.index(0)!=len(response)-1:
                raise ScanUnavailable()
            break
    return bytes(response).rstrip(b"\0\r\n").decode("ascii",errors="strict")


def scanner_version(settings, *, now=None):
    try:
        with _socket(settings) as connection:
            connection.sendall(b"zVERSION\0")
            response=_response(connection)
        match=re.fullmatch(r"ClamAV ([0-9A-Za-z._-]{1,80})/(\d{1,12})/(.{20,40})",response)
        if not match:
            raise ScanUnavailable()
        timestamp=datetime.strptime(match[3],"%a %b %d %H:%M:%S %Y").replace(tzinfo=timezone.utc).timestamp()
        current=time.time() if now is None else now
        if timestamp>current+3600 or current-timestamp>settings.av_max_db_age_seconds:
            raise ScanUnavailable("scan_database_stale")
        return "ClamAV "+match[1],int(match[2])
    except ScanUnavailable:
        raise
    except Exception:
        raise ScanUnavailable() from None


def scan(path, settings):
    engine,version=scanner_version(settings)
    try:
        deadline=time.monotonic()+120
        total=0
        with _socket(settings) as connection,Path(path).open("rb") as handle:
            connection.sendall(b"zINSTREAM\0")
            while chunk:=handle.read(1024*1024):
                total+=len(chunk)
                if total>200*1024**2 or time.monotonic()>=deadline:
                    raise ScanUnavailable()
                connection.settimeout(max(.1,min(10,deadline-time.monotonic())))
                connection.sendall(struct.pack("!I",len(chunk))+chunk)
            connection.sendall(struct.pack("!I",0))
            connection.settimeout(max(.1,min(60,deadline-time.monotonic())))
            response=_response(connection,deadline=deadline)
        if response=="stream: OK":
            return ScanResult(engine,version,int(time.time()*1000))
        if response.startswith("stream: ") and response.endswith(" FOUND"):
            # Limit alerts are rejected as uninspectable, not mislabeled clean.
            if "Heuristics.Limits.Exceeded" in response:
                raise Infected("scan_limit_exceeded")
            if "Heuristics.Encrypted" in response:
                raise Infected("scan_encrypted")
            raise Infected()
        raise ScanUnavailable()
    except (Infected,ScanUnavailable):
        raise
    except Exception:
        raise ScanUnavailable() from None
