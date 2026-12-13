import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const root = "/data/caddy/pki/authorities/local/root.crt";
const host = "localhost"; // Caddy automatically uses its local CA for this hostname.
const ssePath = "/api/stream";
const releasePath = "/api/release";
const spoofed = {
  "CF-Connecting-IP": "198.51.100.7",
  "X-Forwarded-For": "203.0.113.9",
};

function acceptKey(key) {
  return createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
}

function serve() {
  let pending;
  http.createServer((req, res) => {
    if (req.url === ssePath) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: first\n\n");
      pending = res;
      res.once("close", () => { if (pending === res) pending = undefined; });
    } else if (req.url === releasePath && pending) {
      pending.end("data: second\n\n");
      res.writeHead(204).end();
    } else {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(req.headers));
    }
  }).listen(3000, "127.0.0.1");

  http.createServer().on("upgrade", (req, socket) => {
    socket.on("error", () => socket.destroy());
    socket.once("end", () => socket.end());
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey(req.headers["sec-websocket-key"])}\r\n\r\n`);
  }).listen(4301, "127.0.0.1");
}

function request(address, path, { secure = true, expectDrop = false, headers = {} } = {}) {
  const tls = secure ? { ca: readFileSync(root), servername: host } : {};
  return new Promise((resolve, reject) => {
    let connected = false;
    const client = secure ? https : http;
    const req = client.get({ hostname: address, path, agent: false, ...tls,
      headers: { Host: host, ...spoofed, ...headers } }, resolve);
    req.on("socket", (socket) => socket.once(secure ? "secureConnect" : "connect", () => { connected = true; }));
    req.on("upgrade", (response, socket) => { socket.destroy(); resolve(response); });
    req.on("error", (error) => {
      if (expectDrop && connected && error.code === "ECONNRESET") resolve(undefined);
      else reject(error);
    });
    req.setTimeout(5000, () => req.destroy(new Error(`Timed out requesting ${path}`)));
  });
}

async function echoedIp(address, path) {
  const response = await request(address, path);
  assert.equal(response.statusCode, 200);
  let body = "";
  for await (const chunk of response.setEncoding("utf8")) body += chunk;
  return JSON.parse(body)["x-forwarded-for"];
}

async function waitForHealth(address) {
  const deadline = Date.now() + 15_000;
  while (true) {
    try {
      assert.equal(await echoedIp(address, "/health"), "127.0.0.1");
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await delay(100);
    }
  }
}

async function checkStreams(address) {
  const response = await request(address, ssePath);
  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"], /^text\/event-stream/);
  const lines = createInterface({ input: response })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, "data: first");
  assert.equal((await lines.next()).value, "");
  // Keep the second chunk at the upstream until the client has read the first event.
  const release = await request(address, releasePath);
  release.resume();
  assert.equal(release.statusCode, 204);
  assert.equal((await lines.next()).value, "data: second");
  assert.equal((await lines.next()).value, "");
  assert.equal((await lines.next()).done, true);

  for (const path of ["/screen/test-capability/websockify", "/screen/test-capability/terminal"]) {
    const key = randomBytes(16).toString("base64");
    const upgrade = await request(address, path, { headers: {
      Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": key,
    } });
    assert.equal(upgrade.statusCode, 101);
    assert.equal(upgrade.headers["sec-websocket-accept"], acceptKey(key));
  }
}

const [check, address, expected] = process.argv.slice(2);
switch (check) {
  case "serve":
    serve();
    break;
  case "health":
    await waitForHealth(address);
    break;
  case "proxy": {
    assert.equal(await echoedIp(address, "/api/echo"), expected);
    const redirect = await request(address, "/health", { secure: false });
    redirect.resume();
    assert.equal(redirect.statusCode, 308);
    assert.equal(redirect.headers.location, `https://${host}/health`);
    await checkStreams(address);
    break;
  }
  case "blocked":
    for (const secure of [true, false]) {
      assert.equal(await request(address, "/health", { secure, expectDrop: true }), undefined);
    }
    break;
  default:
    throw new Error("Unknown edge proxy fixture command.");
}
