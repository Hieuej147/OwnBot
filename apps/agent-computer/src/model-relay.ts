import { randomBytes, randomUUID } from "node:crypto";
import { writeFile, rename, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { CODEX_KEY_FLAGS, MODEL_REQUEST_HEADERS, MODEL_REQUEST_MAX_BYTES, type AgentModelReply, type AgentStdioOutput } from "../../../packages/contracts/src/sandbox.ts";
import { CODEX_GATEWAY_ACCOUNT_ID as account, type OwnerProviderMode } from "../../../packages/contracts/src/providers.ts";

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const fakeAccess = [encode({ alg: "none", typ: "JWT" }), encode({
  exp: 4_102_444_800, sub: account,
  "https://api.openai.com/auth": { chatgpt_account_id: account },
}), "AA"].join(".");
const fakeTokens = { id_token: fakeAccess, access_token: fakeAccess, refresh_token: "ownbot-placeholder", account_id: account };
const MAX_PENDING = 8;

type RelayFrame = Extract<AgentStdioOutput, { type: "model_request" | "model_ack" | "model_cancel" }>;

export async function openModelRelay(send: (frame: RelayFrame) => Promise<void>) {
  const nonce = randomBytes(24).toString("hex");
  const pending = new Map<number, ServerResponse>();
  let next = 0;
  let bufferedBytes = 0;
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 5_000 }, (request, response) => {
    const url = request.url ?? "";
    if (!url.startsWith(`/${nonce}/`) || url.length > 1024) { response.writeHead(404).end(); return; }
    const path = url.slice(nonce.length + 1);
    const method = request.method;
    if ((method !== "GET" && method !== "POST") || pending.size >= MAX_PENDING) {
      response.writeHead(429).end();
      return;
    }
    if (path === "/oauth/token" && method === "POST") {
      request.resume();
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(fakeTokens));
      return;
    }
    const id = ++next;
    pending.set(id, response);
    let sent = false;
    response.once("close", () => {
      if (pending.delete(id) && sent && !response.writableFinished) void send({ type: "model_cancel", id }).catch(() => {});
    });
    void (async () => {
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          if (bufferedBytes + chunk.length > MODEL_REQUEST_MAX_BYTES) { response.writeHead(413).end(); return; }
          size += chunk.length;
          bufferedBytes += chunk.length;
          chunks.push(chunk);
        }
        if (response.destroyed) return;
        const headers = Object.fromEntries(MODEL_REQUEST_HEADERS.flatMap((name) => {
          const value = request.headers[name];
          return typeof value === "string" && value.length <= 2048 ? [[name, value]] : [];
        }));
        sent = true;
        await send({ type: "model_request", id, method, path, headers, ...(size ? { body: Buffer.concat(chunks).toString("base64") } : {}) });
      } catch {
        response.destroy();
      } finally {
        bufferedBytes -= size;
      }
    })();
  });
  server.on("upgrade", (_request, socket) => {
    socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject).listen(0, "127.0.0.1", resolve); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/${nonce}`,
    nonce,
    answer(frame: AgentModelReply) {
      const response = pending.get(frame.id);
      if (!response) return;
      if (frame.type === "model_head") { response.writeHead(frame.status, frame.headers).flushHeaders(); return; }
      if (frame.type === "model_end") {
        pending.delete(frame.id);
        if (frame.failed) response.destroy();
        else response.end();
        return;
      }
      response.write(Buffer.from(frame.data, "base64"), (error) => {
        if (error) response.destroy();
        else if (pending.has(frame.id)) void send({ type: "model_ack", id: frame.id }).catch(() => response.destroy());
      });
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

export async function providerGatewayLaunch(profile: string, mode: OwnerProviderMode, home: string, relay: { url: string; nonce: string }) {
  const noProxy = { NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" };
  if (profile === "claude") {
    return { args: [], env: {
      ...noProxy, ANTHROPIC_BASE_URL: relay.url, ANTHROPIC_AUTH_TOKEN: relay.nonce,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    } };
  }
  if (profile !== "codex") throw new Error("Invalid model relay profile");
  const flags = [
    "-c", `chatgpt_base_url="${relay.url}/backend-api/"`,
    "-c", `openai_base_url="${relay.url}${mode === "owner_subscription" ? "/backend-api/codex" : "/v1"}"`,
    "-c", "analytics.enabled=false", "-c", "features.hooks=false", "-c", "features.plugins=false", "-c", "features.apps=false",
  ];
  const file = join(home, "auth.json");
  if (mode === "owner_api_key") {
    return { args: [
      ...CODEX_KEY_FLAGS.map((item) => item.replace("https://api.openai.com/v1", relay.url + "/v1")), ...flags,
    ], env: { ...noProxy, OPENAI_API_KEY: relay.nonce, CODEX_REFRESH_TOKEN_URL_OVERRIDE: relay.url + "/oauth/token" } };
  }
  const temporary = join(home, ".ownbot-auth-" + randomUUID());
  try {
    await writeFile(temporary, JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: fakeTokens, last_refresh: new Date().toISOString() }), {
      mode: 0o600, flag: "wx",
    });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
  return { args: flags, env: { ...noProxy, CODEX_REFRESH_TOKEN_URL_OVERRIDE: relay.url + "/oauth/token" } };
}
