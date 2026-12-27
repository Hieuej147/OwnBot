// Caddy's dynamic upstreams do not run active health checks. Serve only the
// IPv4 addresses that passed the API health probe on the private bridge.
import { createSocket } from "node:dgram";
import { resolve4 } from "node:dns/promises";
import { setTimeout as delay } from "node:timers/promises";

const queryName = "\x03api\x00";
let healthy = [];
const dns = createSocket("udp4");

async function refresh() {
  try {
    const addresses = await resolve4("api");
    const results = await Promise.all(addresses.map(async (address) => {
      try {
        const response = await fetch(`http://${address}:3000/health`, {
          redirect: "error", signal: AbortSignal.timeout(900),
        });
        await response.body?.cancel();
        return response.status === 200 ? address : undefined;
      } catch { return undefined; }
    }));
    healthy = results.filter(Boolean);
  } catch { healthy = []; }
}

dns.on("message", (query, peer) => {
  // Answer a single IN A/AAAA question for api. Extra EDNS data is ignored.
  const end = 12 + queryName.length;
  if (query.length < end + 4 || query.readUInt16BE(4) !== 1 || (query[2] & 0xf8) ||
      query.subarray(12, end).toString("ascii").toLowerCase() !== queryName || query.readUInt16BE(end + 2) !== 1) return;
  const type = query.readUInt16BE(end);
  const addresses = type === 1 ? healthy : [];
  const packet = Buffer.alloc(end + 4 + 16 * addresses.length);
  query.copy(packet, 0, 0, end + 4);
  packet.writeUInt16BE(0x8400 | (query[2] & 1) << 8, 2); // Response, authoritative, echo RD.
  packet.writeUInt16BE(addresses.length, 6);
  packet.fill(0, 8, 12);
  addresses.forEach((address, index) => {
    const offset = end + 4 + index * 16;
    packet.writeUInt16BE(0xc00c, offset); // Name pointer to the question.
    packet.writeUInt16BE(1, offset + 2);
    packet.writeUInt16BE(1, offset + 4);
    packet.writeUInt32BE(1, offset + 6);
    packet.writeUInt16BE(4, offset + 10);
    Buffer.from(address.split(".").map(Number)).copy(packet, offset + 12);
  });
  dns.send(packet, peer.port, peer.address, () => {});
});
dns.on("error", () => { process.exitCode = 1; dns.close(); });
dns.bind(5353);
while (process.exitCode !== 1) {
  await refresh();
  await delay(1000);
}
