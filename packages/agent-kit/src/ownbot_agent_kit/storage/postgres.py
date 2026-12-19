import asyncio
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from hashlib import sha256
import logging

from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer
from langgraph.store.base import BaseStore, PutOp
from langgraph.store.postgres.aio import AsyncPostgresStore
from psycopg import AsyncConnection, Error
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

from ..lifecycle import RunLease
from . import ConversationStorageConflict, ConversationStorageUnavailable

_PRIVATE_IO = ContextVar("ownbot_postgres_io", default=False)
_ERROR = "Agent storage operation failed"
_CONTROL_SWEEP_LIMIT = 100
_SETUP_LOCK_TIMEOUT = 60
_SETUP_LOCK_POLL = 0.1


class _PrivateDatabaseLogs(logging.Filter):
    def filter(self, record):
        return not _PRIVATE_IO.get()


# Pool workers inherit this context when open() starts them.
for _name in (
    "psycopg", "psycopg.pool", "psycopg.transaction", "psycopg.waiting", "psycopg_pool.sched_async",
    "langgraph.checkpoint.serde.jsonplus",
):
    logging.getLogger(_name).addFilter(_PrivateDatabaseLogs())


@contextmanager
def _database_io():
    token = _PRIVATE_IO.set(True)
    try:
        yield
    except Error:
        raise ConversationStorageUnavailable(_ERROR) from None
    finally:
        _PRIVATE_IO.reset(token)


def _lock_id(domain: str, key: str) -> int:
    digest = sha256(f"ownbot-agent-kit:{domain}:{key}".encode()).digest()
    return int.from_bytes(digest[:8], "big", signed=True)


@dataclass
class _Session:
    connection: AsyncConnection
    key: str
    mutex: asyncio.Lock = field(default_factory=asyncio.Lock)
    active: bool = True


class _LeasePool(AsyncConnectionPool):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.session: ContextVar[_Session | None] = ContextVar("ownbot_postgres_session", default=None)

    @contextmanager
    def bind(self, session: _Session):
        token = self.session.set(session)
        try:
            yield
        finally:
            self.session.reset(token)

    @asynccontextmanager
    async def connection(self, timeout=None):
        # A run can only write on the session that holds its advisory lock.
        # Serialize saver and store calls because both can start transactions.
        with _database_io():
            session = self.session.get()
            if session is None:
                async with super().connection(timeout=timeout) as connection:
                    yield connection
            else:
                async with session.mutex:
                    if not session.active or session.connection.closed:
                        raise ConversationStorageUnavailable(_ERROR)
                    yield session.connection


class _SessionPostgresStore(AsyncPostgresStore):
    # The upstream batching task shares a context across calls. Dispatch through
    # BaseStore's abatch helpers so every operation keeps its caller's lease.
    aget = BaseStore.aget
    aput = BaseStore.aput
    adelete = BaseStore.adelete
    asearch = BaseStore.asearch
    alist_namespaces = BaseStore.alist_namespaces

    def _ensure_task(self) -> None:
        pass


class _PostgresRunLock:
    def __init__(self, pool: _LeasePool, capacity: int):
        self._pool = pool
        self._capacity = capacity
        self._held: set[str] = set()

    async def try_acquire(self, conversation_key: str) -> RunLease | None:
        if conversation_key in self._held:
            return None
        # Reserve one connection for operations outside the run and fail fast at capacity.
        if len(self._held) >= self._capacity:
            raise ConversationStorageUnavailable(_ERROR)
        self._held.add(conversation_key)
        connection = None
        acquired = False
        try:
            with _database_io():
                connection = await self._pool.getconn()
                cursor = await connection.execute(
                    "SELECT pg_try_advisory_lock(%s) AS acquired", (_lock_id("run", conversation_key),),
                )
                acquired = (await cursor.fetchone())["acquired"]
        finally:
            if not acquired:
                try:
                    if connection is not None:
                        # A cancelled query might have acquired the lock before losing its result.
                        await self._return_connection(connection)
                finally:
                    self._held.remove(conversation_key)
        if not acquired:
            return None

        session = _Session(connection, conversation_key)

        async def release() -> None:
            if not session.active:
                return
            session.active = False

            async def return_session() -> None:
                try:
                    async with session.mutex:
                        await self._return_connection(connection)
                finally:
                    self._held.remove(conversation_key)

            task = asyncio.create_task(return_session())
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                await task
                raise

        return RunLease(release, lambda: self._pool.bind(session))

    async def _return_connection(self, connection: AsyncConnection) -> None:
        with _database_io():
            try:
                if not connection.closed:
                    await connection.execute("SELECT pg_advisory_unlock_all()")
            except BaseException as error:
                await connection.close()
                if not isinstance(error, Error):
                    raise
            finally:
                await self._pool.putconn(connection)


class PostgresStorage:
    def __init__(self, database_url: str, *, min_size: int = 1, max_size: int = 16):
        if not 0 <= min_size <= max_size or max_size < 2:
            raise ValueError("Postgres pool needs at least two slots and a valid minimum size")
        self._pool = _LeasePool(
            database_url, min_size=min_size, max_size=max_size, open=False,
            kwargs={"autocommit": True, "prepare_threshold": 0, "row_factory": dict_row},
        )
        self.run_lock = _PostgresRunLock(self._pool, max_size - 1)
        self.checkpointer = AsyncPostgresSaver(
            self._pool,
            serde=JsonPlusSerializer(
                pickle_fallback=False, allowed_json_modules=None, allowed_msgpack_modules=None,
            ),
        )
        self.store = _SessionPostgresStore(self._pool)
        # Use the pinned libraries' transaction fallback on pooled sessions.
        self.checkpointer.supports_pipeline = self.store.supports_pipeline = False

    async def open(self) -> None:
        try:
            with _database_io():
                await self._pool.open(wait=True)
            async with self._pool.connection() as connection:
                try:
                    await self._lock_setup(connection)
                    with self._pool.bind(_Session(connection, "")):
                        await self.checkpointer.setup()
                        await self.store.setup()
                        await self._setup_tracking()
                finally:
                    # Closing releases the lock even if setup or acquisition was interrupted.
                    await connection.close()
            await self._clean_abandoned_controls()
        except BaseException as error:
            await self.close()
            if not isinstance(error, Exception):
                raise
            raise RuntimeError("Agent Postgres storage could not start") from None

    async def close(self) -> None:
        with _database_io():
            await self._pool.close()

    async def _lock_setup(self, connection: AsyncConnection) -> None:
        # The libraries build indexes concurrently, which waits for every running statement. A process
        # blocked in pg_advisory_lock would be one of them and deadlock with the process that holds it.
        async with asyncio.timeout(_SETUP_LOCK_TIMEOUT):
            while True:
                cursor = await connection.execute(
                    "SELECT pg_try_advisory_lock(%s) AS acquired", (_lock_id("setup", ""),),
                )
                if (await cursor.fetchone())["acquired"]:
                    return
                await asyncio.sleep(_SETUP_LOCK_POLL)

    async def _setup_tracking(self) -> None:
        async with self._pool.connection() as connection:
            await connection.execute("""
                CREATE TABLE IF NOT EXISTS ownbot_agent_checkpoints (
                    checkpoint_id text PRIMARY KEY,
                    conversation_key text NOT NULL,
                    created_at timestamptz NOT NULL DEFAULT now(),
                    control_lock_key text
                )
                """)
            await connection.execute("""
                CREATE INDEX IF NOT EXISTS ownbot_agent_checkpoints_conversation_idx
                ON ownbot_agent_checkpoints (conversation_key)
                """)
            await connection.execute("""
                CREATE INDEX IF NOT EXISTS ownbot_agent_checkpoints_control_idx
                ON ownbot_agent_checkpoints (created_at, checkpoint_id) WHERE control_lock_key IS NOT NULL
                """)

    async def track_checkpoint(self, conversation_key: str, checkpoint_id: str) -> None:
        control_lock_key = None
        if checkpoint_id == conversation_key and checkpoint_id.startswith("control-"):
            session = self._pool.session.get()
            control_lock_key = session.key if session is not None else conversation_key
        async with self._pool.connection() as connection:
            cursor = await connection.execute("""
                INSERT INTO ownbot_agent_checkpoints (checkpoint_id, conversation_key, control_lock_key)
                VALUES (%s, %s, %s)
                ON CONFLICT (checkpoint_id) DO UPDATE SET conversation_key = EXCLUDED.conversation_key
                WHERE ownbot_agent_checkpoints.conversation_key = EXCLUDED.conversation_key
                RETURNING 1
                """, (checkpoint_id, conversation_key, control_lock_key))
            if await cursor.fetchone() is None:
                raise ConversationStorageConflict("Checkpoint belongs to a different conversation")

    async def delete_conversation(self, conversation_key: str) -> None:
        async with self._pool.connection() as connection:
            cursor = await connection.execute("""
                SELECT checkpoint_id FROM ownbot_agent_checkpoints WHERE conversation_key = %s
                """, (conversation_key,))
            checkpoints = await cursor.fetchall()
        for row in checkpoints:
            await self.checkpointer.adelete_thread(row["checkpoint_id"])
        # The store matches complete namespace segments, including nested namespaces.
        while items := await self.store.asearch((conversation_key,), limit=100, refresh_ttl=False):
            await self.store.abatch([PutOp(item.namespace, item.key, None) for item in items])
        # Keep ownership until all deletes complete so a retry can finish partial cleanup.
        async with self._pool.connection() as connection:
            await connection.execute("""
                DELETE FROM ownbot_agent_checkpoints WHERE conversation_key = %s
                """, (conversation_key,))

    async def _clean_abandoned_controls(self) -> None:
        async with self._pool.connection() as connection:
            cursor = await connection.execute("""
                SELECT conversation_key, control_lock_key FROM ownbot_agent_checkpoints
                WHERE control_lock_key IS NOT NULL ORDER BY created_at, checkpoint_id LIMIT %s
                """, (_CONTROL_SWEEP_LIMIT,))
            controls = await cursor.fetchall()
        for row in controls:
            lease = await self.run_lock.try_acquire(row["control_lock_key"])
            if lease is not None:
                try:
                    with lease.scope():
                        await self.delete_conversation(row["conversation_key"])
                finally:
                    await lease()
