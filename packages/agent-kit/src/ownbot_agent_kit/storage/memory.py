from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.store.base import BaseStore
from langgraph.store.memory import InMemoryStore

from ..lifecycle import InProcessRunLock
from . import ConversationStorageConflict


class InMemoryStorage:
    def __init__(self, *, checkpointer: BaseCheckpointSaver | None = None, store: BaseStore | None = None):
        self.checkpointer = checkpointer if checkpointer is not None else InMemorySaver()
        self.store = store if store is not None else InMemoryStore()
        self.run_lock = InProcessRunLock()
        self._owners: dict[str, str] = {}
        self._checkpoints: dict[str, set[str]] = {}

    async def open(self) -> None:
        pass

    async def close(self) -> None:
        pass

    async def track_checkpoint(self, conversation_key: str, checkpoint_id: str) -> None:
        if self._owners.setdefault(checkpoint_id, conversation_key) != conversation_key:
            raise ConversationStorageConflict("Checkpoint belongs to a different conversation")
        self._checkpoints.setdefault(conversation_key, set()).add(checkpoint_id)

    async def delete_conversation(self, conversation_key: str) -> None:
        checkpoints = self._checkpoints.get(conversation_key, set())
        for checkpoint_id in checkpoints:
            await self.checkpointer.adelete_thread(checkpoint_id)
        prefix = (conversation_key,)
        while items := await self.store.asearch(prefix, limit=100):
            for item in items:
                await self.store.adelete(item.namespace, item.key)
        # Keep ownership until all deletes complete so a retry can finish partial cleanup.
        self._checkpoints.pop(conversation_key, None)
        for checkpoint_id in checkpoints:
            del self._owners[checkpoint_id]
