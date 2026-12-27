import { GATEWAY_SIGN_IN_BODY_MAX_BYTES, PERSONAL_PROVIDER_ANSWER_BODY_MAX_BYTES, SKILL_UPLOAD_MAX_BYTES } from "@ownbot/contracts";
import type { MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { RequestError } from "./errors.ts";

export const MAX_AUTH_REQUEST_BYTES = 64 * 1024;
export const MAX_INVITATION_REQUEST_BYTES = 4 * 1024;
const MAX_API_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_RUN_REQUEST_BYTES = 16 * 1024 * 1024;

const apiCaps = new Map([
  ["/api/agents/:botId/runs", MAX_RUN_REQUEST_BYTES],
  ["/api/skills/import/preview", SKILL_UPLOAD_MAX_BYTES],
  ["/api/skills/import/save", SKILL_UPLOAD_MAX_BYTES],
  ["/api/admin/voice", 16 * 1024],
  ["/api/admin/voice/test", 16 * 1024],
  ["/api/me/devices/sign-in/request", 1024],
  ["/api/me/devices/sign-in/decision", 1024],
  ["/api/me/providers/:provider/login/:flowId/answer", PERSONAL_PROVIDER_ANSWER_BODY_MAX_BYTES],
  ["/api/me/providers/:provider/gateway/login/:flowId/answer", GATEWAY_SIGN_IN_BODY_MAX_BYTES],
]);

type BodySource = Pick<ReadableStream<Uint8Array>, "cancel">;

function refuse(source: BodySource): never {
  void source.cancel().catch(() => {});
  throw new RequestError("body_too_large");
}

/** Node delimits a fixed-length message. For streaming bodies, count bytes before the parser. */
export async function limitRequestBody(request: Request, maxBytes: number): Promise<Request> {
  if (!request.body) return request;
  const length = request.headers.get("content-length");
  if (length !== null && !request.headers.has("transfer-encoding")) {
    const bytes = Number(length);
    if (!/^\d+$/.test(length) || !Number.isSafeInteger(bytes) || bytes > maxBytes) refuse(request.body);
    return request;
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) refuse(reader);
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Request(request, { body, duplex: "half" } as RequestInit & { duplex: "half" });
}

export function requestBodyLimit(maxBytes: number): MiddlewareHandler {
  return async (c, next) => {
    c.req.raw = await limitRequestBody(c.req.raw, maxBytes);
    await next();
  };
}

export const apiRequestBodyLimit: MiddlewareHandler = async (c, next) => {
  if (c.req.raw.body) {
    const route = matchedRoutes(c).find(({ method }) => method === c.req.method);
    // These services cap the declared size and count bytes while forwarding the stream.
    const streamsUpload = (route?.method === "POST" && route.path === "/api/bots/:botId/sandbox/files/upload")
      || (route?.method === "PUT" && route.path === "/api/artifacts/uploads/:botId/:uploadId");
    const checksVoiceBody = route?.path === "/api/voice/:botId/transcribe" || route?.path === "/api/voice/:botId/speak";
    const checksVaultBody = route?.path === "/api/vault/requests/:interruptId/answer" || route?.path === "/api/vault/keys/:id";
    if (route && !streamsUpload && !checksVoiceBody && !checksVaultBody) {
      c.req.raw = await limitRequestBody(c.req.raw, apiCaps.get(route.path) ?? MAX_API_REQUEST_BYTES);
    }
  }
  await next();
};
