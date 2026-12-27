import { Hono, type Context } from "hono";
import { setTimeout as delay } from "node:timers/promises";
import {
  USER_COMPUTER_INTERNAL_PATH, USER_COMPUTER_MAX_MESSAGE_BYTES, UserComputerCommandPreferenceSchema, UserComputerDownloadFrameSchema, UserComputerGrantSchema, UserComputerIdSchema,
  USER_COMPUTER_FORWARD_PATH, UserComputerForwardRequestSchema,
  UserComputerInternalRequestSchema, UserComputerListSchema, type UserComputerFrame, type UserComputerWorkerRequest,
} from "@ownbot/contracts";
import {
  createUserComputerVerifier, userComputerLines, USER_COMPUTER_SIGNATURE_HEADER,
} from "../../../../packages/contracts/src/user-computer.node.ts";
import { RequestError } from "../http/errors.ts";
import { limitRequestBody } from "../http/request-body-limit.ts";
import { COMPUTER_FORWARD_START_MS, type UserComputerService } from "../services/user-computers.ts";
import { isPrivateComputerAddress } from "../http/user-computer-forwarding.ts";
import { socketPeer } from "../http/client-ip.ts";
import { parseBody } from "./bots.ts";

function id(raw: string) {
  const value = UserComputerIdSchema.safeParse(raw);
  if (!value.success) throw new RequestError("not_found");
  return value.data;
}

export function userComputerRoutes(service: UserComputerService) {
  const app = new Hono();
  app.get("/me/computers", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(UserComputerListSchema.parse(await service.list(c.get("actorId"))));
  });
  app.delete("/me/computers/:id", async (c) => {
    await service.remove(c.get("actorId"), id(c.req.param("id")));
    return c.body(null, 204);
  });
  app.get("/bots/:id/user-computer-grant", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(UserComputerGrantSchema.parse(await service.grant(c.get("actorId"), id(c.req.param("id")))));
  });
  app.put("/bots/:id/user-computer-grant", async (c) => {
    const botId = id(c.req.param("id"));
    const { enabled } = await parseBody(c, UserComputerGrantSchema.pick({ enabled: true }));
    return c.json(UserComputerGrantSchema.parse(await service.grant(c.get("actorId"), botId, enabled)));
  });
  app.put("/bots/:id/user-computer-grant/commands", async (c) => {
    const botId = id(c.req.param("id"));
    const { runWithoutAsking } = await parseBody(c, UserComputerCommandPreferenceSchema);
    return c.json(UserComputerGrantSchema.parse(await service.setCommandPreference(c.get("actorId"), botId, runWithoutAsking)));
  });
  return app;
}

type ComputerDispatch = (...args: Parameters<UserComputerService["dispatch"]>) =>
  AsyncGenerator<UserComputerFrame> | Promise<AsyncGenerator<UserComputerFrame>>;

export function internalUserComputerRoutes(service: { dispatch: ComputerDispatch }, key?: string, now = Date.now) {
  return computerRpcRoutes({
    path: USER_COMPUTER_INTERNAL_PATH, key, now, parse: UserComputerInternalRequestSchema.parse,
    dispatch: ({ scope, computerId, request }, signal, input) => service.dispatch(scope, computerId, request, signal, input),
  });
}

export function forwardUserComputerRoutes(service: Pick<UserComputerService, "dispatchForwarded">, key: string) {
  return computerRpcRoutes({
    path: USER_COMPUTER_FORWARD_PATH, key, now: Date.now,
    allow: (c) => isPrivateComputerAddress(socketPeer(c)),
    parse(value) {
      const envelope = UserComputerForwardRequestSchema.parse(value);
      const remaining = envelope.deadline - Date.now();
      if (remaining <= 0 || remaining > COMPUTER_FORWARD_START_MS + 5_000) throw new RequestError("not_found");
      return envelope;
    },
    dispatch: (envelope, signal, input) => service.dispatchForwarded(envelope, signal, input),
  });
}

function computerRpcRoutes<Envelope extends { request?: UserComputerWorkerRequest }>(options: {
  path: string;
  key?: string;
  now: () => number;
  allow?: (c: Context) => boolean;
  parse: (body: unknown) => Envelope;
  dispatch: (envelope: Envelope, signal: AbortSignal, input?: Parameters<ComputerDispatch>[4]) => ReturnType<ComputerDispatch>;
}) {
  const app = new Hono();
  const { path, key, now, allow, parse, dispatch } = options;
  const verify = key && createUserComputerVerifier(key, now);
  app.post(path, async (c) => {
    if (allow && !allow(c)) throw new RequestError("not_found");
    const client = c.req.raw.signal;
    const abort = new AbortController();
    const disconnected = () => abort.abort();
    if (client.aborted) abort.abort();
    else client.addEventListener("abort", disconnected, { once: true });
    const bodyAbort = new AbortController();
    const streamBody = c.req.header("content-type") === "application/x-ndjson";
    const bodyStream = c.req.raw.body;
    const requestBodyIdle = streamBody ? AbortSignal.timeout(15_000) : undefined;
    const lines = streamBody && bodyStream
      ? userComputerLines(bodyStream, USER_COMPUTER_MAX_MESSAGE_BYTES, AbortSignal.any([abort.signal, bodyAbort.signal]))
      : undefined;
    // Apply the header deadline independently of the file transfer.
    const expireHeader = () => abort.abort();
    requestBodyIdle?.addEventListener("abort", expireHeader, { once: true });
    const clean = () => {
      abort.abort();
      client.removeEventListener("abort", disconnected);
      void lines?.return(undefined).catch(() => undefined);
    };
    let parsed;
    try {
      const body = lines
        ? (await lines.next()).value
        : await (await limitRequestBody(c.req.raw, USER_COMPUTER_MAX_MESSAGE_BYTES)).text();
      if (typeof body !== "string" || Buffer.byteLength(body) > USER_COMPUTER_MAX_MESSAGE_BYTES ||
        !verify || !verify(path, body, c.req.header(USER_COMPUTER_SIGNATURE_HEADER))) {
        throw new RequestError("not_found");
      }
      parsed = parse(JSON.parse(body));
      if (Boolean(lines) !== (parsed.request?.type === "files.download")) throw new RequestError("not_found");
    } catch (error) {
      clean();
      if (error instanceof RequestError) throw error;
      throw new RequestError("not_found");
    } finally {
      requestBodyIdle?.removeEventListener("abort", expireHeader);
    }
    const { request } = parsed;
    const input: Parameters<ComputerDispatch>[4] = lines ? async function* (signal) {
      const stop = () => bodyAbort.abort();
      const timer = setTimeout(stop, 120_000);
      signal.addEventListener("abort", stop, { once: true });
      try {
        signal.throwIfAborted();
        for (;;) {
          const line = await lines.next();
          if (line.done) throw new Error("Computer download ended before its final frame");
          timer.refresh();
          const frame = UserComputerDownloadFrameSchema.parse(JSON.parse(line.value));
          if (frame.type === "end") {
            if (!(await lines.next()).done) throw new Error("Unexpected data after computer download");
            yield frame;
            return;
          }
          yield frame;
        }
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      }
    } : undefined;
    const frames = await Promise.resolve().then(() => dispatch(parsed, abort.signal, input)).catch((error) => {
      clean();
      throw error;
    });
    const streaming = request && request.type !== "ping";
    let pending: ReturnType<typeof frames.next> | undefined;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const wait = new AbortController();
        try {
          pending ??= frames.next();
          const next = streaming ? await Promise.race([
            pending, delay(5_000, null, { signal: wait.signal, ref: false }),
          ]) : await pending;
          if (next === null) {
            controller.enqueue(encoder.encode('{"type":"working"}\n'));
            return;
          }
          pending = undefined;
          if (!abort.signal.aborted && !next.done) {
            controller.enqueue(encoder.encode(JSON.stringify(next.value) + "\n"));
          } else {
            controller.close();
            clean();
          }
        } catch (error) {
          clean();
          controller.error(error);
        } finally {
          wait.abort();
        }
      },
      async cancel() {
        abort.abort();
        clean();
        await frames.return(undefined);
      },
    });
    return c.body(stream, 200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
  });
  return app;
}
