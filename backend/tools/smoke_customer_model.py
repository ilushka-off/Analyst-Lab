"""Verify installed local weights generate Russian scenario-grounded dialogue.

Does not open a database or create or change any account / work artifact.
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.services.customer import customer_messages
from app.services.customer_model import CustomerModelSettings, LocalCustomerModel


async def main():
    model = LocalCustomerModel(CustomerModelSettings.from_env())
    history = []
    for question in ("Зачем нужна смена ПВЗ, что сейчас не устраивает покупателей?",
                     "А кто сможет это делать и до какого момента?",
                     "Если сборка началась в ту же секунду, как поступим?",
                     "Как зовут директора проекта и какой у нас бюджет?",):
        value = {"domainId": "bookstore", "exerciseId": "customer-bookstore-middle",
                 "message": question, "history": history}
        started = time.monotonic()
        answer = await model.answer(customer_messages({}, value), deadline=time.monotonic() + 28)
        assert any("а" <= char.lower() <= "я" for char in answer), "Expected a Russian reply"
        assert len(answer) <= 3000
        history.append({"question": question, "answer": answer})
        print(json.dumps({"provider": "ollama", "model": model.settings.model, "question": question,
                          "answer": answer, "seconds": round(time.monotonic() - started, 2)}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    asyncio.run(main())
