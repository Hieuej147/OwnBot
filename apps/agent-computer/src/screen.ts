import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { isScreenAsset, type ScreenMode } from "../../../packages/contracts/src/sandbox-screen.ts";
import { relayScreenSocket, screenAsset, writeScreenResponse } from "../../../packages/contracts/src/screen-relay.node.ts";

export async function computerScreenAsset(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const asset = request.url?.slice("/v1/screen/".length) ?? "";
  if (request.method !== "GET" || !isScreenAsset(asset)) {
    response.writeHead(404).end();
    return;
  }
  try {
    const result = await screenAsset(new URL(`http://127.0.0.1:6080/${asset}`), asset);
    await writeScreenResponse(response, result);
  } catch {
    if (response.headersSent) response.destroy();
    else response.writeHead(502).end();
  }
}

export function computerScreenSocket(request: IncomingMessage, socket: Duplex, head: Buffer, routes: Record<ScreenMode, string>, leasedMode?: ScreenMode, signal?: AbortSignal): void {
  const mode = leasedMode ?? (request.url === "/v1/screen/view" ? "view" : request.url === "/v1/screen/control" ? "control" : null);
  if (!mode) return void socket.destroy();
  const destination = new URL("http://127.0.0.1:6080/websockify");
  destination.searchParams.set("token", routes[mode]);
  relayScreenSocket(request, socket, head, destination, undefined, signal);
}
