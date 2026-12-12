import asyncio
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse
from starlette.requests import ClientDisconnect

from .core import AgentSettings, RunAgent, RunContext
from .core.wire import encode_run, read_request


class AgentStream(StreamingResponse):
    def __init__(self, events, active_threads: set[str], checkpoint_id: str):
        super().__init__(
            events, media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )
        self.active_threads = active_threads
        self.checkpoint_id = checkpoint_id

    async def __call__(self, scope, receive, send):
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
                    await self.body_iterator.aclose()
                finally:
                    self.active_threads.remove(self.checkpoint_id)


def create_app(agent: RunAgent, *, settings: AgentSettings, path: str = "/") -> FastAPI:
    app = FastAPI(
        docs_url=None, redoc_url=None, openapi_url=None,
        telemetry={"tracing": False, "metrics": False, "logs": False, "auto_configure": False},
    )
    active_threads: set[str] = set()

    @app.get(f"{path.rstrip('/')}/health")
    async def health():
        return {"status": "ok"}

    @app.post(path)
    async def run(request: Request):
        authorization = request.headers.getlist("authorization")
        if len(authorization) != 1 or not settings.authenticate(authorization[0]):
            raise HTTPException(401, "Unauthorized", headers={"WWW-Authenticate": "Bearer"})
        if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
            raise HTTPException(415, "Expected application/json")
        try:
            body = bytearray()
            async for chunk in request.stream():
                if len(body) + len(chunk) > settings.max_request_bytes:
                    raise HTTPException(413, "Request too large")
                body.extend(chunk)
            data = read_request(bytes(body), settings.profile)
        except (ValueError, ClientDisconnect):
            raise HTTPException(400, "Invalid run input") from None

        checkpoint_id = settings.checkpoint_id(data.thread_id)
        if checkpoint_id in active_threads:
            raise HTTPException(409, "Thread already running")
        active_threads.add(checkpoint_id)
        context = RunContext(data, checkpoint_id, settings.profile)

        return AgentStream(encode_run(agent, context), active_threads, checkpoint_id)

    return app
