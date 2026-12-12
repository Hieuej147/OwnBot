"""Local MCP server for exercising OwnBot connectors."""

import hmac
import os
from contextlib import asynccontextmanager
from typing import Annotated

import uvicorn
from mcp.server._otel import OpenTelemetryMiddleware
from mcp.server.mcpserver import MCPServer
from mcp.types import ToolAnnotations
from pydantic import BaseModel, ConfigDict, Field
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.responses import JSONResponse


class StrictInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    label: Annotated[str, Field(min_length=1, max_length=24, pattern=r"^[a-z]+$")]
    count: Annotated[int, Field(ge=1, le=5)]


class BearerAuth:
    def __init__(self, app, token):
        self.app = app
        self.token = token

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and self.token:
            headers = dict(scope["headers"])
            given = headers.get(b"authorization", b"")
            if not hmac.compare_digest(given, f"Bearer {self.token}".encode()):
                response = JSONResponse({"error": "unauthorized"}, status_code=401, headers={"WWW-Authenticate": "Bearer"})
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)


def create_app():
    server = MCPServer("OwnBot sample", subscriptions=False)
    server.middleware[:] = [item for item in server.middleware if not isinstance(item, OpenTelemetryMiddleware)]
    notes: dict[str, str] = {}
    read = ToolAnnotations(read_only_hint=True, destructive_hint=False)
    write = ToolAnnotations(read_only_hint=False, destructive_hint=False)
    destructive = ToolAnnotations(read_only_hint=False, destructive_hint=True)

    @server.tool(annotations=read)
    def echo(text: str) -> str:
        """Return the supplied text."""
        return text

    @server.tool(annotations=read)
    def add(a: int, b: int) -> int:
        """Add two integers."""
        return a + b

    @server.tool(annotations=read)
    def list_notes() -> dict[str, str]:
        """List notes stored in memory."""
        return notes.copy()

    @server.tool(annotations=write)
    def save_note(title: str, body: str) -> str:
        """Store a note in memory."""
        notes[title] = body
        return title

    @server.tool(annotations=destructive)
    def delete_note(title: str) -> str:
        """Delete a note from memory."""
        if title not in notes:
            raise ValueError("Note does not exist")
        del notes[title]
        return title

    @server.tool(annotations=read)
    def repeat_label(input: StrictInput) -> str:
        """Repeat a strictly validated label."""
        return input.label * input.count

    if os.environ.get("OWNBOT_SAMPLE_MCP_EXTRA_TOOLS") == "1":
        for index in range(1, 31):
            def dummy() -> str:
                return "dummy"
            server.tool(name=f"dummy_{index:02}", annotations=read)(dummy)

    http = server.streamable_http_app()
    sse = server.sse_app()

    @asynccontextmanager
    async def lifespan(app):
        async with http.router.lifespan_context(http):
            yield

    token = os.environ.get("OWNBOT_SAMPLE_MCP_TOKEN", "")
    return Starlette(routes=[*http.routes, *sse.routes], lifespan=lifespan, middleware=[Middleware(BearerAuth, token=token)])


if __name__ == "__main__":
    uvicorn.run(create_app(), host="127.0.0.1", port=int(os.environ.get("OWNBOT_SAMPLE_MCP_PORT", "8130")))
