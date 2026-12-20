import asyncio
from weakref import WeakValueDictionary

from ownbot_agent_kit.langgraph.inputs import conversation_namespace, request_input

from .config import ResearchError, ResearchSettings


class RunBudget:
    def __init__(self, settings: ResearchSettings):
        self._limits = {"searches": settings.searches, "reads": settings.reads, "tasks": settings.tasks}
        self._parallel = settings.parallel_tasks
        self._lock = asyncio.Lock()
        self._slots: WeakValueDictionary[tuple[str, ...], asyncio.Semaphore] = WeakValueDictionary()

    def task_slot(self, runtime) -> asyncio.Semaphore:
        namespace = conversation_namespace(runtime, "research_budget")
        slots = self._slots.get(namespace)
        if slots is None:
            slots = asyncio.Semaphore(self._parallel)
            self._slots[namespace] = slots
        return slots

    @staticmethod
    def _turn_id() -> str | None:
        request = request_input.get()
        if request is None:
            return None
        return next((message.id for message in reversed(request.messages)
                     if message.role == "user" and not message.subagent_run_id), None)

    async def _load(self, runtime, namespace):
        item = await runtime.store.aget(namespace, "current")
        turn = self._turn_id()
        if item is not None and (turn is None or item.value["turn"] == turn):
            return {**item.value, "used": dict(item.value["used"])}
        return {"turn": turn, "used": dict.fromkeys(self._limits, 0), "grant": None}

    def _remaining(self, ledger):
        multiplier = 2 if ledger["grant"] is not None else 1
        return {name: max(0, limit * multiplier - ledger["used"][name]) for name, limit in self._limits.items()}

    async def spend(self, runtime, name: str) -> None:
        namespace = conversation_namespace(runtime, "research_budget")
        async with self._lock:
            ledger = await self._load(runtime, namespace)
            if self._remaining(ledger)[name] <= 0:
                raise ResearchError(f"The budget for {name} is exhausted for this turn.")
            ledger["used"][name] += 1
            await runtime.store.aput(namespace, "current", ledger)

    async def mark_fact_checked(self, runtime) -> None:
        namespace = conversation_namespace(runtime, "research_budget")
        async with self._lock:
            ledger = await self._load(runtime, namespace)
            ledger["fact_checked"] = True
            await runtime.store.aput(namespace, "current", ledger)

    async def fact_checked(self, runtime) -> bool:
        namespace = conversation_namespace(runtime, "research_budget")
        async with self._lock:
            ledger = await self._load(runtime, namespace)
            return ledger.get("fact_checked") is True

    async def previous_grant(self, runtime) -> dict | None:
        namespace = conversation_namespace(runtime, "research_budget")
        async with self._lock:
            ledger = await self._load(runtime, namespace)
            if ledger["grant"] is None:
                return None
            if ledger["grant"] == runtime.tool_call_id:
                return {"approved": True, "remaining": self._remaining(ledger)}
            return {"error": "This turn's extra allowance has already been granted."}

    async def apply_approval(self, runtime) -> dict:
        namespace = conversation_namespace(runtime, "research_budget")
        async with self._lock:
            ledger = await self._load(runtime, namespace)
            if ledger["grant"] is None:
                ledger["grant"] = runtime.tool_call_id
                await runtime.store.aput(namespace, "current", ledger)
            return {"approved": True, "remaining": self._remaining(ledger)}
