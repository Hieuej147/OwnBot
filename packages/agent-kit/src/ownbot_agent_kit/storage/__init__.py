from collections.abc import Mapping
import os
from typing import TYPE_CHECKING, Protocol

from ..lifecycle import RunLock

if TYPE_CHECKING:
    from langgraph.checkpoint.base import BaseCheckpointSaver
    from langgraph.store.base import BaseStore

    from ..core.settings import AgentSettings


class ConversationStorageConflict(ValueError):
    pass


class ConversationStorageUnavailable(RuntimeError):
    pass


class ConversationStorage(Protocol):
    @property
    def checkpointer(self) -> "BaseCheckpointSaver": ...

    @property
    def store(self) -> "BaseStore": ...

    @property
    def run_lock(self) -> RunLock: ...

    async def open(self) -> None: ...

    async def close(self) -> None: ...

    async def track_checkpoint(self, conversation_key: str, checkpoint_id: str) -> None: ...

    async def delete_conversation(self, conversation_key: str) -> None:
        """Delete checkpoints and the store prefix while the caller holds the conversation lease."""
        ...


def storage_from_environment(
    settings: "AgentSettings", environment: Mapping[str, str] | None = None,
) -> ConversationStorage:
    env = os.environ if environment is None else environment
    database_url = env.get("AGENT_DATABASE_URL")
    if not database_url:
        from .memory import InMemoryStorage

        return InMemoryStorage()
    if settings.storage_key is None:
        raise RuntimeError("Set AGENT_STORAGE_KEY when AGENT_DATABASE_URL is configured")
    try:
        from .postgres import PostgresStorage
    except ImportError:
        raise RuntimeError("Install the postgres extra to use AGENT_DATABASE_URL") from None
    try:
        return PostgresStorage(database_url, max_size=int(env.get("AGENT_DATABASE_POOL_SIZE") or 16))
    except ValueError:
        raise RuntimeError("AGENT_DATABASE_POOL_SIZE must be a whole number of at least 2") from None
