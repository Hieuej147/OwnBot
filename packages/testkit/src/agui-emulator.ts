import { type IncomingHttpHeaders, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";

/**
 * A stand-in for an external AG-UI agent: an HTTP server on 127.0.0.1
 * that answers each POST with the next scripted response, as server-sent events. No framework, no
 * model: it replays fixture frames, so a test controls exactly what the remote sends.
 */
export type AgUiEmulatorResponse =
  /**
   * The frames as SSE events, one per frame; with `gate`, frame `beforeFrame` and the ones after
   * it are written once `open` resolves (the test decides where a chunk ends). RUN_STARTED and
   * RUN_FINISHED get the request's thread and run ids, as a real agent echoes them (echoIds,
   * default true). Then `end` closes the stream; `hang` keeps it open until the client leaves;
   * `disconnect` drops the socket without closing the stream.
   */
  | {
      kind: "replay";
      frames: readonly object[];
      gate?: { beforeFrame: number; open: Promise<unknown> };
      echoIds?: boolean;
      then?: "end" | "hang" | "disconnect";
    }
  /** A raw SSE body, chunk by chunk; a promise holds the next chunks until it resolves (hostile and oversized streams). */
  | { kind: "raw"; body: ReadonlyArray<string | Promise<unknown>> }
  /** A redirect, e.g. to the cloud metadata address. */
  | { kind: "redirect"; status?: number; location: string }
  /** Any other answer: a status, a content type and a body. */
  | { kind: "status"; status: number; contentType: string; body: string };

export interface AgUiEmulatorRequest {
  method: string | undefined;
  path: string | undefined;
  headers: IncomingHttpHeaders;
  /** The posted body, parsed; null when it was not JSON. */
  body: Record<string, unknown> | null;
  /** The body passes the installed AG-UI run input schema. */
  validInput: boolean;
  /** Resolves when the connection to this request closes. */
  closed: Promise<void>;
  /** Set when it closed: true when the client left before the response ended. */
  clientAborted: boolean;
}

export interface AgUiEmulator {
  /** The agent endpoint; its origin is http://127.0.0.1:<port>. */
  url: string;
  origin: string;
  requests: AgUiEmulatorRequest[];
  /** Queues the responses of the next requests; with an empty queue the last response repeats. */
  respondWith(...responses: AgUiEmulatorResponse[]): void;
  /** Closes the server and every open connection. */
  stop(): Promise<void>;
}

const SSE_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" };

/**
 * Writes and waits for the socket to take it; false once the client has gone. Waiting for the
 * write callback, not only for 'drain': since Node 24.22 a chunked response holds writes until the
 * next tick, and the "disconnect" end of the socket would otherwise drop them unsent.
 */
function write(response: ServerResponse, chunk: string): Promise<boolean> {
  if (response.destroyed || response.writableEnded) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (written: boolean) => {
      response.off("close", onClose);
      resolve(written);
    };
    const onClose = () => done(false);
    response.once("close", onClose);
    response.write(chunk, (error) => done(!error));
  });
}

/** The frame as the agent would send it for this request: RUN_* carry the request's ids. */
function withIds(frame: object, body: Record<string, unknown> | null): object {
  const type = (frame as { type?: unknown }).type;
  if (!body || (type !== "RUN_STARTED" && type !== "RUN_FINISHED" && type !== "RUN_ERROR")) return frame;
  const ids = type === "RUN_ERROR" ? {} : { threadId: body.threadId, runId: body.runId };
  return { ...frame, ...ids };
}

async function respond(answer: AgUiEmulatorResponse, response: ServerResponse, body: Record<string, unknown> | null): Promise<void> {
  switch (answer.kind) {
    case "redirect":
      response.writeHead(answer.status ?? 307, { location: answer.location }).end();
      return;
    case "status":
      response.writeHead(answer.status, { "content-type": answer.contentType }).end(answer.body);
      return;
    case "raw":
      response.writeHead(200, SSE_HEADERS);
      for (const part of answer.body) {
        if (typeof part !== "string") await part;
        else if (!(await write(response, part))) return;
      }
      response.end();
      return;
    case "replay": {
      response.writeHead(200, SSE_HEADERS);
      for (const [index, frame] of answer.frames.entries()) {
        if (index === answer.gate?.beforeFrame) await answer.gate.open;
        const sent = answer.echoIds === false ? frame : withIds(frame, body);
        if (!(await write(response, `data: ${JSON.stringify(sent)}\n\n`))) return;
      }
      // Closes the connection after what was written, without the end of the chunked body.
      if (answer.then === "disconnect") response.socket?.end();
      else if (answer.then !== "hang") response.end();
      return;
    }
  }
}

export async function startAgUiEmulator(...initial: AgUiEmulatorResponse[]): Promise<AgUiEmulator> {
  const queue = [...initial];
  let last: AgUiEmulatorResponse | undefined;
  const requests: AgUiEmulatorRequest[] = [];
  const sockets = new Set<Socket>();

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (part: Buffer) => chunks.push(part));
    req.on("end", () => {
      let body: Record<string, unknown> | null = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        body = null;
      }
      const record: AgUiEmulatorRequest = {
        method: req.method,
        path: req.url,
        headers: req.headers,
        body,
        validInput: RunAgentInputSchema.safeParse(body).success,
        clientAborted: false,
        closed: new Promise<void>((resolve) => {
          res.on("close", () => {
            record.clientAborted = !res.writableEnded;
            resolve();
          });
        }),
      };
      requests.push(record);
      const answer = queue.shift() ?? last;
      last = answer;
      if (!answer) {
        res.writeHead(500, { "content-type": "text/plain" }).end("no scripted response");
        return;
      }
      void respond(answer, res, body);
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;

  return {
    url: `${origin}/agent`,
    origin,
    requests,
    respondWith: (...responses) => void queue.push(...responses),
    stop: () =>
      new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
