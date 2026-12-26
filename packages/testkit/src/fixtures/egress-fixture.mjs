// The controlled target of the sandbox egress Docker test: one container,
// started by packages/testkit/src/sandbox-egress.docker.test.ts from the approved node image, with
// an address on a public-looking test network and one on a private test network. It answers DNS
// (UDP 53) from a fixed table, HTTP on 80 and plain TCP on 443, and counts everything it receives
// per local address, so a test can prove a refused request never arrived (0) and an allowed one
// arrived exactly once. GET :9000/counts returns the counters. No other network use.
import dgram from "node:dgram";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { readFileSync } from "node:fs";

const PUBLIC = process.env.FIXTURE_PUBLIC;
const PRIVATE = process.env.FIXTURE_PRIVATE;
const MEMBER_WEB = process.env.FIXTURE_MEMBER_WEB;
const ZONE = "ownbot-t7.test";

const counts = { dns: {}, http: {}, tcp: {}, open: 0 };
const bump = (table, key) => void (table[key] = (table[key] ?? 0) + 1);
let rebind = 0;

/** The A records of a name; a function answers differently each time. */
const records = {
  [`allowed.${ZONE}`]: () => [PUBLIC],
  [`other.${ZONE}`]: () => [PUBLIC],
  ...(MEMBER_WEB ? { [`web.${ZONE}`]: () => [MEMBER_WEB] } : {}),
  [`mixed.${ZONE}`]: () => [PUBLIC, PRIVATE],
  [`private.${ZONE}`]: () => [PRIVATE],
  [`meta.${ZONE}`]: () => ["169.254.169.254"],
  [`loop.${ZONE}`]: () => ["127.0.0.1"],
  [`rebind.${ZONE}`]: () => [rebind++ % 2 === 0 ? PUBLIC : PRIVATE],
};

function readName(message, offset) {
  const labels = [];
  for (let length = message[offset]; length !== 0; length = message[offset]) {
    labels.push(message.subarray(offset + 1, offset + 1 + length).toString("ascii"));
    offset += length + 1;
  }
  return { name: labels.join(".").toLowerCase(), end: offset + 1 };
}

const dns = dgram.createSocket("udp4");
dns.on("message", (message, peer) => {
  if (message.length < 12) return;
  const { name, end } = readName(message, 12);
  const type = message.readUInt16BE(end);
  bump(counts.dns, name);
  const question = message.subarray(12, end + 4);
  const known = records[name];
  const addresses = known && type === 1 ? known() : [];
  const answers = addresses.map((address) => {
    const answer = Buffer.alloc(16);
    answer.writeUInt16BE(0xc00c, 0); // the name of the question
    answer.writeUInt16BE(1, 2); // A
    answer.writeUInt16BE(1, 4); // IN
    answer.writeUInt32BE(0, 6); // TTL 0: nothing cached between two lookups
    answer.writeUInt16BE(4, 10);
    address.split(".").forEach((part, index) => answer.writeUInt8(Number(part), 12 + index));
    return answer;
  });
  const header = Buffer.alloc(12);
  header.writeUInt16BE(message.readUInt16BE(0), 0);
  header.writeUInt16BE(0x8180 | (known ? 0 : 3), 2); // response, recursion; NXDOMAIN when unknown
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  dns.send(Buffer.concat([header, question, ...answers]), peer.port, peer.address);
});
dns.bind(53, "0.0.0.0");

function servePage(request, response) {
    bump(counts.http, `${request.socket.localAddress}|${(request.headers.host ?? "").toLowerCase()}`);
    if (request.url === "/screen") {
      response.writeHead(200, { "content-type": "text/html", connection: "close" });
      response.end("<title>OwnBot egress fixture</title><body>fixture-ok</body>");
      return;
    }
    if (request.url === "/checkpoint/sign-in") {
      response.writeHead(200, {
        "content-type": "text/html", connection: "close",
        "set-cookie": "checkpoint_fixture=1; Max-Age=3600; Path=/checkpoint; HttpOnly; SameSite=Lax",
      });
      response.end("<title>Checkpoint cookie set</title>");
      return;
    }
    if (request.url === "/checkpoint/status") {
      const signedIn = (request.headers.cookie ?? "").split(/;\s*/).includes("checkpoint_fixture=1");
      response.writeHead(200, { "content-type": "text/html", connection: "close" });
      response.end(signedIn ? "<title>Checkpoint signed in</title>" : "<title>Checkpoint signed out</title>");
      return;
    }
    if (request.url === "/login") {
      response.writeHead(200, { "content-type": "text/html", connection: "close" });
      response.end(`<title>OwnBot screen fixture</title>
        <main><label for="username">Username</label><input id="username" type="email">
        <label for="password">Password</label><input id="password" type="password" autofocus
          oninput="document.title='Fixture password entered'; document.querySelector('output').textContent=this.value">
        <output></output><button onclick="document.querySelector('main').replaceChildren('Signed in')">Sign in</button></main>`);
      return;
    }
    response.writeHead(200, { "content-type": "text/plain", connection: "close" });
    response.end("fixture-ok\n");
}
http.createServer(servePage).listen(80, "0.0.0.0");

const tlsDir = process.env.FIXTURE_TLS_DIR;
if (tlsDir) {
  https.createServer({ key: readFileSync(`${tlsDir}/key.pem`), cert: readFileSync(`${tlsDir}/cert.pem`) }, servePage).listen(443, "0.0.0.0");
} else {
  net.createServer((socket) => {
    bump(counts.tcp, socket.localAddress);
    counts.open += 1;
    socket.on("close", () => void (counts.open -= 1));
    socket.on("error", () => {});
    socket.on("data", () => {});
  }).listen(443, "0.0.0.0");
}

http
  .createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(counts));
  })
  .listen(9000, PUBLIC, () => process.stdout.write("fixture-ready\n"));
