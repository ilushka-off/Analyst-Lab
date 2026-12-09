"""Bounded local-only Ollama adapter. No student-controlled network or tools."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
import json
import os
import re
import threading
import time
from urllib.parse import urlsplit

import httpx

from app.core.http import APIError


@dataclass(frozen=True)
class CustomerModelSettings:
    endpoint: str = "http://127.0.0.1:11434"
    model: str = "qwen3:4b-instruct"
    timeout_seconds: float = 25.0

    def __post_init__(self):
        value = urlsplit(self.endpoint)
        # Literal loopback only: no DNS resolution, arbitrary URLs or remote providers.
        if (value.scheme != "http" or value.hostname not in {"127.0.0.1", "::1"}
                or value.username or value.password or value.path not in {"", "/"}
                or value.query or value.fragment):
            raise ValueError("CUSTOMER_MODEL_ENDPOINT must be an HTTP literal loopback origin")
        if not value.port or not 1024 <= value.port <= 65535:
            raise ValueError("CUSTOMER_MODEL_ENDPOINT requires an unprivileged port")
        if (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*(?::[A-Za-z0-9_.-]+)?", self.model)
                or "cloud" in self.model.lower()):
            raise ValueError("CUSTOMER_MODEL_NAME must name an installed local model")
        if not 1 <= self.timeout_seconds <= 25:
            raise ValueError("CUSTOMER_MODEL_TIMEOUT_SECONDS must be between 1 and 25")
        object.__setattr__(self, "endpoint", self.endpoint.rstrip("/"))

    @classmethod
    def from_env(cls):
        return cls(endpoint=os.environ.get("CUSTOMER_MODEL_ENDPOINT", "http://127.0.0.1:11434"),
                   model=os.environ.get("CUSTOMER_MODEL_NAME", "qwen3:4b-instruct"),
                   timeout_seconds=float(os.environ.get("CUSTOMER_MODEL_TIMEOUT_SECONDS", "25")))


class LocalCustomerModel:
    def __init__(self, settings: CustomerModelSettings, *, transport=None):
        self.settings = settings
        self._slot = threading.BoundedSemaphore(1)
        self._transport = transport

    async def answer(self, messages, *, deadline, cancelled=None):
        if not self._slot.acquire(blocking=False):
            raise APIError(429, "Заказчик отвечает на другой вопрос. Повторите через несколько секунд.",
                           {"code": "CUSTOMER_MODEL_BUSY"})
        try:
            remaining = min(self.settings.timeout_seconds, deadline - time.monotonic() - 0.3)
            if remaining <= 0 or (cancelled is not None and cancelled.is_set()):
                raise APIError(504, "Заказчик не успел ответить. Отправьте вопрос ещё раз.",
                               {"code": "CUSTOMER_MODEL_TIMEOUT"})
            # stream=True lets us enforce a total deadline and a response byte limit;
            # only visible content is retained, never reasoning or model metadata.
            payload = {"model": self.settings.model, "messages": messages, "stream": True,
                       "think": False, "keep_alive": "5m",
                       "options": {"temperature": 0.2, "num_ctx": 8192, "num_predict": 768}}
            end = time.monotonic() + remaining
            answer, received, completed = [], 0, False
            try:
                async with asyncio.timeout(remaining), httpx.AsyncClient(
                        trust_env=False, follow_redirects=False, transport=self._transport,
                        timeout=httpx.Timeout(remaining, connect=min(2.0, remaining))) as client:
                    async with client.stream("POST", self.settings.endpoint + "/api/chat", json=payload) as response:
                        if response.status_code != 200:
                            raise APIError(503, "Локальная нейросеть недоступна. Проверьте запуск Ollama и установленную модель.",
                                           {"code": "CUSTOMER_MODEL_UNAVAILABLE"})
                        async for line in response.aiter_lines():
                            if time.monotonic() >= end or (cancelled is not None and cancelled.is_set()):
                                raise httpx.ReadTimeout("Local generation deadline")
                            received += len(line.encode("utf-8"))
                            if received > 262144:
                                raise ValueError("Model response limit")
                            if not line:
                                continue
                            item = json.loads(line)
                            if not isinstance(item, dict) or item.get("error"):
                                raise ValueError("Invalid model response")
                            content = item.get("message", {}).get("content", "")
                            if not isinstance(content, str):
                                raise ValueError("Invalid model message")
                            answer.append(content)
                            if sum(map(len, answer)) > 3000:
                                raise ValueError("Model answer limit")
                            if item.get("done") is True:
                                if item.get("done_reason") == "length":
                                    raise ValueError("Model generation limit")
                                completed = True
                                break
            except (TimeoutError, httpx.TimeoutException):
                raise APIError(504, "Заказчик не успел ответить. Отправьте вопрос ещё раз.",
                               {"code": "CUSTOMER_MODEL_TIMEOUT"}) from None
            except (httpx.HTTPError, ValueError, UnicodeError, AttributeError, TypeError):
                raise APIError(503, "Локальная нейросеть не смогла ответить. Повторите вопрос.",
                               {"code": "CUSTOMER_MODEL_UNAVAILABLE"}) from None
            result = "".join(answer).strip()
            if not completed or not result or "<think>" in result or "</think>" in result:
                raise APIError(503, "Локальная нейросеть вернула пустой ответ. Повторите вопрос.",
                               {"code": "CUSTOMER_MODEL_UNAVAILABLE"})
            return result
        finally:
            self._slot.release()
