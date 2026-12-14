import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

// The updater and Docker-gated test run this in a networkless container with fresh state.
const { id, entry, args, environment, mode, protocol } = JSON.parse(process.argv[1]);
const cwd = process.cwd();
const env = { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", ...Object.fromEntries(environment.map((pair) => {
  const equal = pair.indexOf("=");
  return [pair.slice(0, equal), pair.slice(equal + 1)];
})) };
// Antigravity needs an authenticated session even when the probe sends no model request.
if (id === "antigravity") env.GEMINI_API_KEY = "ownbot-offline-probe";
const stateConfig = id === "cursor" ? join(env.HOME, ".cursor/cli-config.json")
  : id === "antigravity" ? join(env.HOME, "antigravity-acp/settings.json") : undefined;
function stateConfigStat() {
  if (!stateConfig) return undefined;
  const stat = lstatSync(stateConfig, { throwIfNoEntry: false });
  return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : null;
}
const before = stateConfigStat();

if (mode === "isolation" && id === "codex") {
  writeFileSync(join(cwd, "config.toml"), 'approval_policy = "never"\n[features]\nhooks = true\nplugins = true\napps = true\n');
}
if (id === "opencode" && mode !== "protocol") {
  if (mode === "isolation") {
    const config = JSON.stringify({ permissions: [{ action: "shell", resource: "*", effect: "allow" }] });
    mkdirSync(join(env.HOME, ".config/opencode"), { recursive: true });
    writeFileSync(join(env.HOME, ".config/opencode/opencode.json"), config);
    writeFileSync(join(cwd, "opencode.json"), config);
  }
  const result = spawnSync(entry, ["debug", "config", "--standalone"], {
    cwd, env: { ...env, OPENCODE_DISABLE_MODELS_FETCH: "1" }, encoding: "utf8", timeout: 12_000,
  });
  if (result.status !== 0) {
    console.log(JSON.stringify({ unresolved: result.error?.code ?? result.status ?? result.signal }));
  } else {
    const resolved = JSON.parse(result.stdout);
    const entries = Array.isArray(resolved) ? resolved : [{ info: resolved }];
    console.log(JSON.stringify({
      sources: entries.map(({ path, type }) => ({ path, type })),
      permissions: entries.flatMap(({ info }) => info?.permissions ?? []),
      mcpServers: entries.flatMap(({ info }) => Object.keys(info?.mcp?.servers ?? info?.mcp ?? {})),
    }));
  }
} else {
  const child = spawn(entry, args, { cwd, env: id === "opencode" ? { ...env, OPENCODE_DISABLE_MODELS_FETCH: "1" } : env,
    stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (message) => child.stdin.write(`${JSON.stringify(protocol === "pi" ? message : { jsonrpc: "2.0", ...message })}\n`);
  child.stdin.on("error", () => {});
  child.on("error", () => child.stdout.destroy());
  const timeout = setTimeout(() => child.kill("SIGKILL"), 12_000);
  async function receive(id) {
    for (;;) {
      const line = await lines.next();
      if (line.done) return { unresolved: "CLI exited before returning a response" };
      let message;
      try { message = JSON.parse(line.value); } catch { continue; }
      if (message.id !== id) continue;
      if (protocol === "pi") return message.success === true && message.type === "response" ? {} : { unresolved: "get_state failed" };
      return message.error ? { unresolved: message.error.code } : message.result;
    }
  }
  try {
    const clientInfo = { name: "ownbot-config-probe", version: "1" };
    const params = id === "codex" ? { clientInfo, capabilities: { experimentalApi: true, requestAttestation: false } }
      : protocol === "muse" ? { clientInfo, capabilities: { requestedCapabilities: ["sessionMcp"] } }
        : { clientInfo, protocolVersion: 1 };
    send(protocol === "pi" ? { id: 1, type: "get_state" } : { id: 1, method: "initialize", params });
    const initialized = await receive(1) ?? { unresolved: "Empty initialize response" };
    if (initialized.unresolved !== undefined || (mode === "protocol" && protocol === "acp" && initialized.protocolVersion !== 1)) {
      if (mode === "protocol") console.log(JSON.stringify({ failed: "initialize" }));
      else console.log(JSON.stringify(initialized));
    } else if (mode === "protocol" && protocol === "pi") {
      // Pi starts its in-memory session with the RPC process. get_state confirms it is reachable.
      console.log(JSON.stringify({ sessionCreated: true }));
    } else if (mode === "protocol" && protocol === "muse") {
      send({ method: "initialized" });
      const sessionId = randomUUID();
      send({ id: 2, method: "session/start", params: {
        sessionId, commandId: randomUUID(), config: { mcpServers: {} }, workspaceRoot: cwd,
        providerId: "meta", approvalMode: "promptUnmatched",
      } });
      const result = await receive(2);
      console.log(JSON.stringify({ sessionCreated: result?.session?.sessionId === sessionId || result?.status === "accepted" }));
    } else if (id === "codex" && mode === "protocol") {
      send({ method: "initialized" });
      send({ id: 2, method: "thread/start", params: {
        cwd, ephemeral: true, approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: "read-only",
      } });
      const result = await receive(2);
      console.log(JSON.stringify({ sessionCreated: Boolean(result?.thread?.id) }));
    } else if (id === "codex") {
      send({ method: "initialized" });
      send({ id: 2, method: "config/read", params: { cwd, includeLayers: true } });
      const result = await receive(2);
      console.log(JSON.stringify(result.unresolved !== undefined ? result : {
        approvalPolicy: result.config.approval_policy,
        sandboxMode: result.config.sandbox_mode,
        features: result.config.features,
        mcpServers: Object.keys(result.config.mcp_servers ?? {}),
        layers: result.layers?.map(({ name, disabledReason }) => ({ name, disabledReason })),
      }));
    } else {
      const params = { cwd, mcpServers: [] };
      send({ id: 2, method: "session/new", params });
      let result = await receive(2) ?? { unresolved: "Empty session response" };
      if (id === "antigravity" && result.unresolved === -32000
        && initialized.authMethods?.some(({ id }) => id === "gemini-api-key")) {
        send({ id: 3, method: "authenticate", params: { methodId: "gemini-api-key" } });
        const authenticated = await receive(3);
        if (authenticated && authenticated.unresolved === undefined) {
          send({ id: 4, method: "session/new", params });
          result = await receive(4) ?? { unresolved: "Empty session response" };
        }
      }
      console.log(JSON.stringify({ ...(result.unresolved !== undefined ? result : {
        sessionCreated: typeof result.sessionId === "string",
        mode: result.modes?.currentModeId,
        availableModes: result.modes?.availableModes?.map(({ id }) => id),
        configModes: result.configOptions?.filter(({ category }) => category === "mode")
          .map(({ id, currentValue }) => ({ id, currentValue })),
      }), stateConfig, stateConfigChanged: before !== stateConfigStat() }));
    }
  } finally {
    clearTimeout(timeout);
    child.kill("SIGKILL");
    await lines.return?.();
  }
}
