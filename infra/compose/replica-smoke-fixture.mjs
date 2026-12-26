import { createServer } from "node:http";

const pending = new Map();

// Listen on both stacks: Docker DNS returns the bridge IPv6 address first, and the guarded client pins it.
createServer(async (request, response) => {
  if (request.url === "/pending") {
    response.end(String(pending.size));
    return;
  }
  if (request.url === "/peers") {
    response.end(JSON.stringify([...pending.values()]));
    return;
  }
  if (request.url === "/release" && request.method === "POST") {
    for (const finish of pending.keys()) finish();
    response.writeHead(204).end();
    return;
  }
  if (request.url !== "/agent" || request.method !== "POST") {
    response.writeHead(404).end();
    return;
  }
  let body = "";
  for await (const chunk of request) body += chunk;
  const { threadId, runId } = JSON.parse(body);
  const frame = (type, fields) => `data: ${JSON.stringify({ type, ...fields })}\n\n`;
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(frame("RUN_STARTED", { threadId, runId }));
  const messageId = `fixture-${runId}`;
  const finish = () => response.end(
    frame("TEXT_MESSAGE_START", { messageId, role: "assistant" }) +
    frame("TEXT_MESSAGE_CONTENT", { messageId, delta: "Replica smoke reply." }) +
    frame("TEXT_MESSAGE_END", { messageId }) +
    frame("RUN_FINISHED", { threadId, runId }),
  );
  pending.set(finish, request.socket.remoteAddress);
  response.once("close", () => pending.delete(finish));
}).listen(8090, "::");
