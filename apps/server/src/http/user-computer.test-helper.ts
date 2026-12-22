import { once } from "node:events";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import {
  USER_COMPUTER_CONNECT_PATH, UserComputerFromServerSchema, type UserComputerHello,
} from "@ownbot/contracts";
import type { Db } from "@ownbot/db";
import type { Hono } from "hono";
import { WebSocket } from "ws";
import type { AppAuth } from "../auth/app-auth.ts";
import { computerUpgradeAuth, createComputerSockets } from "./user-computer-socket.ts";

/** Real upgrade and HTTP listener for the opt-in Postgres and browser tests. */
export async function computerSocketFixture(
  db: Db, app: Hono, sockets: ReturnType<typeof createComputerSockets>, auth: AppAuth, origin: string,
  handle?: (request: Request) => Response | Promise<Response>,
) {
  const server = serve({ fetch: handle ?? app.fetch, hostname: "127.0.0.1", port: 0 }) as Server;
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Computer test listener did not bind");
  const url = `http://127.0.0.1:${address.port}`;
  const stop = sockets.attach(server, origin, computerUpgradeAuth(db, auth, origin));
  const clients = new Set<WebSocket>();

  function dial(headers: Record<string, string>) {
    const ws = new WebSocket(`${url.replace("http:", "ws:")}${USER_COMPUTER_CONNECT_PATH}`, { headers });
    clients.add(ws);
    ws.on("error", () => {});
    ws.once("close", () => clients.delete(ws));
    return ws;
  }

  async function hello(key: string, fields: Partial<UserComputerHello> = {}) {
    const ws = dial({ authorization: `Bearer ${key}` });
    await once(ws, "open");
    const event = once(ws, "message");
    const closed = once(ws, "close").then(([code]) => ({ closed: Number(code) } as const));
    ws.send(JSON.stringify({
      type: "hello", name: "Test desktop", platform: "linux", appVersion: "0.1.0", enabled: true, ...fields,
    }));
    const result = await Promise.race([
      closed, event.then(([data]) => UserComputerFromServerSchema.parse(JSON.parse(String(data)))),
    ]);
    return { ws, result, closed };
  }

  return {
    url, dial, hello,
    async close() {
      for (const client of clients) client.terminate();
      stop();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}
