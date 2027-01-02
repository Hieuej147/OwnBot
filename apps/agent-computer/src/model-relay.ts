import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, rename, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CODEX_KEY_FLAGS, OPENCODE_GO_KEY, MODEL_REQUEST_HEADERS, MODEL_REQUEST_MAX_BYTES, type AgentModelReply, type AgentStdioOutput } from "../../../packages/contracts/src/sandbox.ts";
import { ANTIGRAVITY_ACP_DATA_DIR, CODEX_GATEWAY_ACCOUNT_ID as account, COPILOT_GATEWAY_MODEL, INCEPTION_MODELS, KIMI_GATEWAY_MODEL, MISTRAL_GATEWAY_MODEL, PersonalGatewayProviderSchema, type ModelGatewayMode, type PiGatewayBackend } from "../../../packages/contracts/src/providers.ts";

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const fakeAccess = [encode({ alg: "none", typ: "JWT" }), encode({
  exp: 4_102_444_800, sub: account,
  "https://api.openai.com/auth": { chatgpt_account_id: account },
}), "AA"].join(".");
const fakeTokens = { id_token: fakeAccess, access_token: fakeAccess, refresh_token: "ownbot-placeholder", account_id: account };
const MAX_PENDING = 8;

type RelayFrame = Extract<AgentStdioOutput, { type: "model_request" | "model_ack" | "model_cancel" }>;

const openssl = promisify(execFile);

/**
 * A throwaway CA and a loopback server certificate for one relay session. The keys exist only in
 * this process and the computer's /tmp tmpfs while openssl runs. The CA key is discarded, so the CA
 * can sign nothing else.
 */
async function relayCertificate() {
  const dir = await mkdtemp(join(tmpdir(), "ownbot-relay-"));
  const file = (name: string) => join(dir, name);
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  try {
    await openssl("openssl", ["req", "-x509", ...ec, "-keyout", file("ca.key"), "-out", file("ca.pem"), "-days", "2",
      "-subj", "/CN=OwnBot model relay", "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0",
      "-addext", "keyUsage=critical,keyCertSign"]);
    await openssl("openssl", ["req", ...ec, "-keyout", file("leaf.key"), "-out", file("leaf.csr"), "-subj", "/CN=127.0.0.1"]);
    await writeFile(file("leaf.ext"), "subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=critical,CA:FALSE\n" +
      "keyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n");
    await openssl("openssl", ["x509", "-req", "-in", file("leaf.csr"), "-CA", file("ca.pem"), "-CAkey", file("ca.key"),
      "-set_serial", "0x" + randomBytes(16).toString("hex"), "-days", "2", "-extfile", file("leaf.ext"), "-out", file("leaf.pem")]);
    const [key, cert, ca] = await Promise.all(["leaf.key", "leaf.pem", "ca.pem"].map((name) => readFile(file(name), "utf8")));
    return { key: key!, cert: cert!, ca: ca! };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The loopback endpoint the CLI calls with placeholder credentials. Codex refuses a workspace backend
 * that is not HTTPS, so its relay serves TLS with a per-session CA that only that CLI trusts.
 */
export async function openModelRelay(send: (frame: RelayFrame) => Promise<void>, options: { tls?: boolean } = {}) {
  const nonce = randomBytes(24).toString("hex");
  const pending = new Map<number, ServerResponse>();
  let next = 0;
  let bufferedBytes = 0;
  const certificate = options.tls ? await relayCertificate() : undefined;
  const settings = { requestTimeout: 30_000, headersTimeout: 5_000 };
  const handle = (request: IncomingMessage, response: ServerResponse) => {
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
  };
  const server = certificate
    ? createTlsServer({ ...settings, key: certificate.key, cert: certificate.cert }, handle)
    : createServer(settings, handle);
  server.on("upgrade", (_request, socket) => {
    socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject).listen(0, "127.0.0.1", resolve); });
  return {
    url: `${certificate ? "https" : "http"}://127.0.0.1:${(server.address() as AddressInfo).port}/${nonce}`,
    nonce,
    ...(certificate ? { ca: certificate.ca } : {}),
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

const RELAY_ENV = ["CODEX_CA_CERTIFICATE", "CODEX_REFRESH_TOKEN_URL_OVERRIDE", "OPENAI_API_KEY"];

async function writeHomeFile(home: string, name: string, data: string) {
  const temporary = join(home, ".ownbot-" + randomUUID());
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: "wx" });
    await rename(temporary, join(home, name));
  } finally { await rm(temporary, { force: true }); }
  return join(home, name);
}

export async function providerGatewayLaunch(
  profile: string, mode: ModelGatewayMode, home: string, relay: { url: string; nonce: string; ca?: string },
  config: { piBackend?: PiGatewayBackend; opencode?: string; model?: string } = {},
): Promise<{ args: string[]; env: Record<string, string>; cleanup?: () => Promise<void> }> {
  if (mode === "personal_gateway" && !PersonalGatewayProviderSchema.safeParse(profile).success) throw new Error("Invalid model relay profile");
  const subscription = mode === "owner_subscription" || mode === "personal_gateway";
  const noProxy = { NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" };
  if (profile === "claude") {
    // The proxy denies Anthropic hosts here, so WebFetch skips its domain lookup on api.anthropic.com.
    return { args: ["--settings", JSON.stringify({ skipWebFetchPreflight: true })], env: {
      // A subscription placeholder makes the CLI read the plan usage headers and report its session and
      // weekly limits; with ANTHROPIC_AUTH_TOKEN it treats the account as an API key and ignores them.
      ...noProxy, ANTHROPIC_BASE_URL: relay.url,
      ...(subscription ? { CLAUDE_CODE_OAUTH_TOKEN: relay.nonce } : { ANTHROPIC_AUTH_TOKEN: relay.nonce }),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    } };
  }
  if (profile === "copilot" || profile === "antigravity") {
    if (mode === "owner_subscription") throw new Error("Invalid model relay profile");
    if (profile === "copilot") {
      return { args: ["--disable-builtin-mcps"], env: {
        ...noProxy, COPILOT_OFFLINE: "true", COPILOT_AUTO_UPDATE: "false", COPILOT_PROVIDER_TYPE: "openai", COPILOT_PROVIDER_WIRE_API: "responses",
        COPILOT_PROVIDER_BASE_URL: relay.url + "/v1", COPILOT_PROVIDER_API_KEY: relay.nonce, COPILOT_MODEL: config.model ?? COPILOT_GATEWAY_MODEL,
      } };
    }
    const directory = join(home, ANTIGRAVITY_ACP_DATA_DIR);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    // ACP selects the Gemini API credential from this profile, using the key from its environment.
    await writeHomeFile(directory, "settings.json", JSON.stringify({ modelProvider: "gemini", auth: { type: "gemini-api-key" } }));
    return { args: [], env: {
      ...noProxy, GEMINI_API_KEY: relay.nonce, GOOGLE_GEMINI_BASE_URL: relay.url, AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    } };
  }
  if (profile === "mistral" && mode !== "shared") {
    return { args: [], env: {
      ...noProxy, MISTRAL_API_KEY: relay.nonce, VIBE_ENABLE_TELEMETRY: "0",
      // Vibe offers only the models its config defines; the built-in alias keeps its own API model name.
      VIBE_ACTIVE_MODEL: config.model ?? MISTRAL_GATEWAY_MODEL,
      ...(config.model && config.model !== MISTRAL_GATEWAY_MODEL
        ? { VIBE_MODELS: JSON.stringify([{ name: config.model, provider: "mistral", alias: config.model }]) } : {}),
      VIBE_PROVIDERS: JSON.stringify([{
        name: "mistral", backend: "mistral", api_style: "openai", api_base: relay.url + "/v1",
        api_key_env_var: "MISTRAL_API_KEY", preserve_api_base: true,
      }]),
    } };
  }
  if (profile === "kimi" && mode !== "shared") {
    // Keep ACP's default config, session metadata and a placeholder login in the computer's own
    // gateway state volume. KIMI_BASE_URL overrides providers.*.base_url in each CLI process.
    const directory = join(home, ".kimi");
    const credentials = join(directory, "credentials");
    await mkdir(credentials, { recursive: true, mode: 0o700 });
    await writeHomeFile(credentials, "kimi-code.json", JSON.stringify({
      access_token: "ownbot-placeholder", refresh_token: "", expires_at: 4_102_444_800,
      expires_in: 0, token_type: "Bearer", scope: "",
    }));
    const model = config.model ?? KIMI_GATEWAY_MODEL;
    await writeHomeFile(directory, "config.toml", [
      `default_model = "${model}"`,
      "telemetry = false",
      "[providers.ownbot]",
      'type = "kimi"',
      'base_url = "http://127.0.0.1:1/v1"',
      'api_key = "ownbot-placeholder"',
      // Quoted: a model id may hold dots, which a bare TOML key reads as nested tables.
      `[models."${model}"]`,
      'provider = "ownbot"',
      `model = "${model}"`,
      "max_context_size = 262144",
      'capabilities = ["thinking", "image_in"]',
      "",
    ].join("\n"));
    return { args: [], env: {
      ...noProxy, KIMI_CLI_NO_AUTO_UPDATE: "1", KIMI_DISABLE_TELEMETRY: "1", KIMI_SHARE_DIR: directory, KIMI_BASE_URL: relay.url + "/v1", KIMI_API_KEY: relay.nonce,
    } };
  }
  if (profile !== "codex" && mode === "owner_subscription") throw new Error("Invalid model relay profile");
  if (profile === "opencode") {
    const managed = JSON.parse(config.opencode ?? "{}");
    return { args: [], env: {
      ...noProxy, OPENCODE_DISABLE_MODELS_FETCH: "1",
      [OPENCODE_GO_KEY]: JSON.stringify({
        ...managed,
        policies: [
          ...(managed.policies ?? []),
          { action: "provider.use", resource: "*", effect: "deny" },
          { action: "provider.use", resource: "opencode-go", effect: "allow" },
        ],
        providers: { "opencode-go": {
          package: "@opencode/ai/providers/openai-compatible",
          settings: { apiKey: relay.nonce, baseURL: relay.url + "/v1" },
          discovery: { format: "openai" },
        } },
      }),
    } };
  }
  if (profile !== "codex") {
    const provider = profile === "pi" ? config.piBackend : profile;
    if (!provider || !["pi", "inception", "deepseek", "openrouter"].includes(profile)) throw new Error("Invalid model relay profile");
    // Each session has its own relay URL. Pi reads models.json before choosing its initial model.
    const directory = await mkdtemp(join(tmpdir(), "ownbot-pi-models-"));
    const cleanup = () => rm(directory, { recursive: true, force: true });
    try {
      await writeHomeFile(directory, "models.json", JSON.stringify({ providers: {
        [provider]: {
          baseUrl: relay.url + (provider === "anthropic" ? "" : "/v1"),
          apiKey: relay.nonce,
          ...(provider === "inception" ? { api: "openai-completions", models: INCEPTION_MODELS } : {}),
        },
      } }));
      return { args: [], env: {
        ...noProxy, PI_CODING_AGENT_DIR: directory, PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", PI_OFFLINE: "1",
      }, cleanup };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
  const flags = [
    "-c", `chatgpt_base_url="${relay.url}/backend-api/"`,
    "-c", `openai_base_url="${relay.url}${subscription ? "/backend-api/codex" : "/v1"}"`,
    "-c", "analytics.enabled=false", "-c", "features.hooks=false", "-c", "features.plugins=false", "-c", "features.apps=false",
    // Compressed bodies would reach the provider without their content-encoding, and the gateway rewrites
    // the placeholder account id in plain JSON, so requests stay uncompressed.
    "-c", "features.enable_request_compression=false",
    // Bot commands Codex runs must not trust the relay CA or learn the relay's address and nonce.
    "-c", `shell_environment_policy.exclude=${JSON.stringify(RELAY_ENV)}`,
  ];
  // Codex adds this CA to its trust roots; real provider hosts keep the system store.
  const caFile = relay.ca ? await writeHomeFile(home, `.ownbot-relay-ca-${randomUUID()}.pem`, relay.ca) : undefined;
  const cleanup = caFile ? () => rm(caFile, { force: true }) : undefined;
  const refresh = { ...noProxy, ...(caFile ? { CODEX_CA_CERTIFICATE: caFile } : {}), CODEX_REFRESH_TOKEN_URL_OVERRIDE: relay.url + "/oauth/token" };
  if (!subscription) {
    return { args: [
      ...CODEX_KEY_FLAGS.map((item) => item.replace("https://api.openai.com/v1", relay.url + "/v1")), ...flags,
    ], env: { ...refresh, OPENAI_API_KEY: relay.nonce }, cleanup };
  }
  try {
    await writeHomeFile(home, "auth.json",
      JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: fakeTokens, last_refresh: new Date().toISOString() }));
    return { args: flags, env: refresh, cleanup };
  } catch (error) {
    await cleanup?.();
    throw error;
  }
}
