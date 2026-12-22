import { Hono } from "hono";
import {
  USER_COMPUTER_INTERNAL_PATH, UserComputerGrantSchema, UserComputerIdSchema,
  UserComputerInternalRequestSchema, UserComputerListSchema, type UserComputerFrame,
} from "@ownbot/contracts";
import {
  createUserComputerVerifier, USER_COMPUTER_SIGNATURE_HEADER,
} from "../../../../packages/contracts/src/user-computer.node.ts";
import { RequestError } from "../http/errors.ts";
import { requestBodyLimit } from "../http/request-body-limit.ts";
import type { UserComputerService } from "../services/user-computers.ts";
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
    const { enabled } = await parseBody(c, UserComputerGrantSchema);
    return c.json(UserComputerGrantSchema.parse(await service.grant(c.get("actorId"), botId, enabled)));
  });
  return app;
}

type ComputerDispatch = (...args: Parameters<UserComputerService["dispatch"]>) =>
  AsyncGenerator<UserComputerFrame> | Promise<AsyncGenerator<UserComputerFrame>>;

export function internalUserComputerRoutes(service: { dispatch: ComputerDispatch }, key?: string, now = Date.now) {
  const app = new Hono();
  const verify = key && createUserComputerVerifier(key, now);
  app.post(USER_COMPUTER_INTERNAL_PATH, requestBodyLimit(4096), async (c) => {
    const body = await c.req.text();
    if (!verify || !verify(USER_COMPUTER_INTERNAL_PATH, body, c.req.header(USER_COMPUTER_SIGNATURE_HEADER))) {
      throw new RequestError("not_found");
    }
    let input: unknown;
    try {
      input = JSON.parse(body);
    } catch {
      throw new RequestError("not_found");
    }
    const parsed = UserComputerInternalRequestSchema.safeParse(input);
    if (!parsed.success) throw new RequestError("not_found");
    const { scope, computerId, request } = parsed.data;
    const abort = new AbortController();
    const disconnected = () => abort.abort();
    const client = c.req.raw.signal;
    if (client.aborted) abort.abort();
    else client.addEventListener("abort", disconnected, { once: true });
    const clean = () => client.removeEventListener("abort", disconnected);
    const frames = await Promise.resolve().then(() => service.dispatch(scope, computerId, request, abort.signal)).catch((error) => {
      clean();
      throw error;
    });
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await frames.next();
          if (!abort.signal.aborted && !next.done) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify(next.value) + "\n"));
          } else {
            controller.close();
            clean();
          }
        } catch (error) {
          clean();
          controller.error(error);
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
