import os
import socket
import subprocess
import sys
import unittest
from contextlib import asynccontextmanager

import httpx2
from mcp import ClientSession
from mcp.client.sse import sse_client
from mcp.client.streamable_http import streamable_http_client


@asynccontextmanager
async def session(origin, transport, token=None):
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    if transport == "sse":
        async with sse_client(f"{origin}/sse", headers=headers) as streams:
            async with ClientSession(*streams) as client:
                await client.initialize()
                yield client
    else:
        async with httpx2.AsyncClient(headers=headers) as http:
            async with streamable_http_client(f"{origin}/mcp", http_client=http) as streams:
                async with ClientSession(*streams) as client:
                    await client.initialize()
                    yield client


class SampleServerTest(unittest.IsolatedAsyncioTestCase):
    def start_server(self, token=None, extra=False):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        env = os.environ.copy()
        env.pop("OWNBOT_SAMPLE_MCP_TOKEN", None)
        env.update(OWNBOT_SAMPLE_MCP_PORT=str(port), OWNBOT_SAMPLE_MCP_EXTRA_TOOLS="1" if extra else "0")
        if token:
            env["OWNBOT_SAMPLE_MCP_TOKEN"] = token
        process = subprocess.Popen([sys.executable, "server.py"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
        self.addCleanup(process.wait)
        self.addCleanup(process.terminate)
        self.addCleanup(process.stderr.close)
        for line in process.stderr:
            if "Uvicorn running on" in line:
                break
        else:
            self.fail("Server failed to start")
        return f"http://127.0.0.1:{port}"

    async def test_transports_without_auth_and_tool_contract(self):
        origin = self.start_server(extra=True)
        for transport in ("streamable_http", "sse"):
            with self.subTest(transport=transport):
                async with session(origin, transport) as client:
                    tools = {tool.name: tool for tool in (await client.list_tools()).tools}
                    self.assertEqual(len(tools), 36)
                    self.assertTrue(tools["echo"].annotations.read_only_hint)
                    self.assertFalse(tools["save_note"].annotations.read_only_hint)
                    self.assertTrue(tools["delete_note"].annotations.destructive_hint)
                    self.assertEqual((await client.call_tool("echo", {"text": "hello"})).content[0].text, "hello")
                    schema = tools["repeat_label"].input_schema
                    self.assertFalse(schema["$defs"]["StrictInput"]["additionalProperties"])
                    result = await client.call_tool("repeat_label", {"input": {"label": "a", "count": 2, "extra": 1}})
                    self.assertTrue(result.is_error)

    async def test_bearer_auth_on_both_transports(self):
        origin = self.start_server(token="sample-test-token")
        async with httpx2.AsyncClient() as http:
            for path in ("/mcp", "/sse", "/messages/"):
                self.assertEqual((await http.get(origin + path)).status_code, 401)
                self.assertEqual((await http.get(origin + path, headers={"Authorization": "Bearer wrong"})).status_code, 401)
        for transport in ("streamable_http", "sse"):
            with self.subTest(transport=transport):
                async with session(origin, transport, "sample-test-token") as client:
                    self.assertEqual((await client.call_tool("echo", {"text": "authorized"})).content[0].text, "authorized")


if __name__ == "__main__":
    unittest.main()
