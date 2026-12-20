from collections.abc import Awaitable, Callable
from contextlib import AbstractContextManager, nullcontext
from dataclasses import dataclass
from typing import Protocol


@dataclass(frozen=True)
class RunLease:
    release: Callable[[], Awaitable[None]]
    scope: Callable[[], AbstractContextManager[None]] = nullcontext

    async def __call__(self) -> None:
        await self.release()


class RunLock(Protocol):
    async def try_acquire(self, conversation_key: str) -> RunLease | None: ...


class InProcessRunLock:
    def __init__(self):
        self._held: set[str] = set()

    async def try_acquire(self, conversation_key: str) -> RunLease | None:
        if conversation_key in self._held:
            return None
        self._held.add(conversation_key)

        async def release() -> None:
            self._held.remove(conversation_key)

        return RunLease(release)
