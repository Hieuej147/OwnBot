import asyncio
from contextlib import asynccontextmanager, nullcontext
import logging
import math
from uuid import uuid4

from ag_ui.core.capabilities import AgentCapabilities, IdentityCapabilities
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import Response, StreamingResponse
from pydantic import TypeAdapter
from starlette.requests import ClientDisconnect

from ..core import AgentSettings, RunAgent, RunContext
from ..core.encoding import encode_run
from ..core.request import IDENTIFIER, conversation_identity, read_request
from ..lifecycle import InProcessRunLock, with_keepalive
from ..lifecycle.keepalive import Wait
from ..storage import ConversationStorage, ConversationStorageConflict, ConversationStorageUnavailable

logger = logging.getLogger(__name__)


class AgentStream(StreamingResponse):
    def __init__(self, events, release, cleanup):
        super().__init__(
            events, media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )
        self.release = release
        self.cleanup = cleanup

    async def __call__(self, scope, receive, send):
        with getattr(self.release, "scope", nullcontext)():
            await self._stream(receive, send)

    async def _stream(self, receive, send):
        reader = asyncio.create_task(self.listen_for_disconnect(receive))
        writer = asyncio.create_task(self.stream_response(send))
        try:
            await asyncio.wait({reader, writer}, return_when=asyncio.FIRST_COMPLETED)
            if writer.done():
                await writer
        except OSError:
            pass
        finally:
            reader.cancel()
            writer.cancel()
            try:
                await asyncio.gather(reader, writer, return_exceptions=True)
            finally:
                try:
                    try:
                        await self.body_iterator.aclose()
                    finally:
                        if self.cleanup is not None:
                            try:
                                await self.cleanup()
                            except ConversationStorageUnavailable:
                                logger.warning("Agent storage operation failed")
                finally:
                    await self.release()


def create_app(
    agent: RunAgent, *, settings: AgentSettings, path: str = "/",
    storage: ConversationStorage | None = None,
    identity: IdentityCapabilities | dict[str, str] | None = None,
    host_tools: list[str] | tuple[str, ...] | None = None,
    keepalive_interval: float = 15, keepalive_wait: Wait = asyncio.sleep,
) -> FastAPI:
    if not math.isfinite(keepalive_interval) or not 0 < keepalive_interval <= 15:
        raise ValueError("Keepalive interval must be greater than zero and at most 15 seconds")
    if storage is None:
        storage = getattr(agent, "storage", None)
    run_lock = storage.run_lock if storage is not None else InProcessRunLock()
    custom = None
    if host_tools is not None:
        names = TypeAdapter(list[str] | tuple[str, ...]).validate_python(host_tools, strict=True)
        custom = {"ownbot": {"hostTools": list(names)}}
    capabilities = AgentCapabilities(
        identity=IdentityCapabilities.model_validate(identity) if identity is not None else None, custom=custom,
    )
    info_body = capabilities.model_dump_json(by_alias=True, exclude_none=True).encode()
    if len(info_body) > 16 * 1024:
        raise ValueError("Agent capabilities exceed 16 KiB")

    @asynccontextmanager
    async def lifespan(_app):
        if storage is not None:
            await storage.open()
        try:
            yield
        finally:
            if storage is not None:
                await storage.close()

    app = FastAPI(
        docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan,
        telemetry={"tracing": False, "metrics": False, "logs": False, "auto_configure": False},
    )
    route_prefix = path.rstrip("/")

    def authenticate(request: Request) -> None:
        authorization = request.headers.getlist("authorization")
        if len(authorization) != 1 or not settings.authenticate(authorization[0]):
            raise HTTPException(401, "Unauthorized", headers={"WWW-Authenticate": "Bearer"})

    async def acquire(conversation_key):
        try:
            release = await run_lock.try_acquire(conversation_key)
        except ConversationStorageUnavailable:
            raise HTTPException(503, "Agent storage is unavailable") from None
        if release is None:
            raise HTTPException(409, "Conversation already running")
        return release

    @app.get(f"{route_prefix}/health")
    async def health():
        return {"status": "ok"}

    @app.get(f"{route_prefix}/info")
    async def info(request: Request):
        authenticate(request)
        return Response(info_body, media_type="application/json")

    @app.delete(f"{route_prefix}/threads/{{conversation_id:path}}")
    async def delete_thread(request: Request, conversation_id: str):
        authenticate(request)
        if storage is None or not IDENTIFIER.fullmatch(conversation_id):
            raise HTTPException(404, "Not found")
        conversation_key = settings.checkpoint_id(conversation_id)
        release = await acquire(conversation_key)
        try:
            with getattr(release, "scope", nullcontext)():
                await storage.delete_conversation(conversation_key)
        except ConversationStorageUnavailable:
            raise HTTPException(503, "Agent storage is unavailable") from None
        finally:
            await release()
        return Response(status_code=204)

    @app.post(path)
    async def run(request: Request):
        authenticate(request)
        if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
            raise HTTPException(415, "Expected application/json")
        try:
            body = bytearray()
            async for chunk in request.stream():
                if len(body) + len(chunk) > settings.max_request_bytes:
                    raise HTTPException(413, "Request too large")
                body.extend(chunk)
            data = read_request(bytes(body), settings.profile)
            conversation_id, purpose = conversation_identity(data)
        except (ValueError, ClientDisconnect):
            raise HTTPException(400, "Invalid run input") from None

        conversation_key = settings.checkpoint_id(conversation_id)
        release = await acquire(conversation_key)
        try:
            checkpoint_id = settings.checkpoint_id(data.thread_id) if purpose == "chat" else f"control-{uuid4().hex}"
            state_key = checkpoint_id if purpose == "control" else conversation_key
            context = RunContext(data, checkpoint_id, settings.profile, conversation_id, state_key, purpose)
            cleanup = None
            if storage is not None:
                with getattr(release, "scope", nullcontext)():
                    await storage.track_checkpoint(state_key, checkpoint_id)
                if purpose == "control":
                    cleaned = False

                    async def cleanup():
                        nonlocal cleaned
                        if not cleaned:
                            await storage.delete_conversation(state_key)
                            cleaned = True
            events = encode_run(agent, context, cleanup=cleanup)
            return AgentStream(with_keepalive(events, keepalive_interval, keepalive_wait), release, cleanup)
        except ConversationStorageConflict:
            await release()
            raise HTTPException(409, "Checkpoint already belongs to a conversation") from None
        except ConversationStorageUnavailable:
            await release()
            raise HTTPException(503, "Agent storage is unavailable") from None
        except BaseException:
            await release()
            raise

    return app
