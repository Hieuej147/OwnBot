import { chmod, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";

const socket = "/run/ownbot-supervisor/control.sock";
const loopback = { host: "127.0.0.1", port: 4300 };
const onHost = process.env.OWNBOT_SUPERVISOR_TUNNEL === "host";

if (onHost) await rm(socket, { force: true });
const server = createServer({ allowHalfOpen: true }, (client) => {
  const upstream = createConnection({ ...(onHost ? loopback : { path: socket }), allowHalfOpen: true });
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
  client.on("close", () => upstream.destroy());
  upstream.on("close", () => client.destroy());
  client.pipe(upstream).pipe(client);
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(onHost ? socket : loopback, resolve);
});
if (onHost) await chmod(socket, 0o600);
server.unref();
