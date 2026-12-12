// A fake ACP agent with a browser sign-in, for acp-sign-in.test.ts. `authenticate` opens its page
// with `xdg-open` (whatever is first on PATH), waits on a loopback callback for the code, and
// answers once the callback came with code=ok. Before that it asks the client something, which the
// client must refuse.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: "browser-auth", name: "Browser" }] } });
  } else if (message.method === "authenticate") {
    send({ id: 900, method: "fs/read_text_file", params: { path: "/etc/passwd" } });
    const server = createServer((request, response) => {
      const url = new URL(request.url, "http://127.0.0.1");
      response.end("done");
      if (url.pathname === "/callback" && url.searchParams.get("code") === "ok") {
        server.close();
        send({ id: message.id, result: {} });
      }
    });
    server.listen(0, "127.0.0.1", () => {
      spawn("xdg-open", [`https://auth.example.test/sign-in?port=${server.address().port}`], { stdio: "ignore" });
    });
  } else if (message.id === 900) {
    process.stderr.write(`refused: ${message.error?.code}\n`);
  }
}
