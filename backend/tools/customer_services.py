"""Manage the optional native Ollama runtime in Analyst Lab's persistent directory.

Installation and model downloads are explicit setup actions. The app runner only
restarts an already installed local runtime; it never downloads or calls cloud models.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import time
import urllib.error
import urllib.request

from local_services import persistent_directory

DEFAULT_MODEL = "qwen3:4b-instruct"
DEFAULT_ENDPOINT = "http://127.0.0.1:11434"


def _get(endpoint, path):
    # Ignore machine-wide proxies: all dialogue stays on the loopback interface.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(endpoint + path, timeout=1) as response:
        return json.load(response)


def ensure_customer_model(environment=None, *, optional=True):
    environment = environment or os.environ
    endpoint = environment.get("CUSTOMER_MODEL_ENDPOINT", DEFAULT_ENDPOINT)
    if endpoint != DEFAULT_ENDPOINT:
        # A custom loopback service is administered separately and still validated
        # by CustomerModelSettings in the API process.
        return False
    try:
        _get(endpoint, "/api/version")
        return True
    except (OSError, ValueError, urllib.error.URLError):
        pass
    root = persistent_directory() / "ollama"
    binary = root / "bin/ollama"
    if not binary.is_file():
        if optional:
            return False
        raise RuntimeError("Install the native Ollama runtime before enabling customer dialogue")
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    env = {**os.environ, "OLLAMA_HOST": "127.0.0.1:11434", "OLLAMA_MODELS": str(root / "models"),
           "OLLAMA_NO_CLOUD": "1", "OLLAMA_DEBUG": "0", "OLLAMA_NUM_PARALLEL": "1", "OLLAMA_MAX_LOADED_MODELS": "1",
           "OLLAMA_MAX_QUEUE": "1", "OLLAMA_KEEP_ALIVE": "5m", "OLLAMA_CONTEXT_LENGTH": "8192",
           "OLLAMA_KV_CACHE_SIZE": "0", "OLLAMA_KV_CACHE_DIR": str(root / "cache")}
    log_path = root / "server.log"
    descriptor = os.open(log_path, os.O_CREAT | os.O_APPEND | os.O_WRONLY, 0o600)
    try:
        subprocess.Popen([str(binary), "serve"], env=env, stdin=subprocess.DEVNULL,
                         stdout=descriptor, stderr=subprocess.STDOUT, start_new_session=True)
    finally:
        os.close(descriptor)
    for _ in range(100):
        try:
            _get(endpoint, "/api/version")
            return True
        except (OSError, ValueError, urllib.error.URLError):
            time.sleep(.1)
    raise RuntimeError("The local customer model runtime did not start; see its private server log")


if __name__ == "__main__":
    ensure_customer_model(optional=False)
    print("Local customer model runtime is listening on 127.0.0.1:11434")
