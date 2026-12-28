import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { ACP_REASONING_CATEGORIES, acpConfigAfterChange, acpReasoningValues, acpSelectOptions, acpThinkingLevel } from "../../../packages/contracts/src/acp-configuration.ts";
import { agentKeyEnvironment, CODEX_KEY_FLAGS, OPENCODE_GO_KEY } from "../../../packages/contracts/src/sandbox.ts";
import { ProviderModelsSchema } from "../../../packages/contracts/src/provider-settings.ts";
import { redactCliOutput } from "../../../packages/contracts/src/step-label.ts";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { mergeAgentKeyEnvironment } from "./agent-key-environment.ts";

type Row = Record<string, unknown>;
type Protocol = "acp" | "codex" | "claude" | "pi" | "muse";
const LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;
type Effort = typeof LEVELS[number];
type Model = { id: string; name: string; efforts: Effort[]; defaultEffort?: Effort; isDefault?: boolean };
const MAX_MODELS = 1000;
const CLI_EXIT_GRACE_MS = 3_000;
const KEY_FILE = "/opt/ownbot/provider-home/.ownbot-api-key";
const TOKEN = /\b(?:(?:sk-(?:ant-|proj-)?|gh[opurs]_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/;
const clientInfo = { name: "ownbot", version: "1" };
const row = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const rows = (value: unknown): Row[] => array(value).map(row);
const string = (value: unknown) => typeof value === "string" ? value : undefined;
const piEffort = (value: unknown) => value === "off" ? "none" : value;

function effort(value: unknown): Effort | undefined {
  return LEVELS.find((level) => level === value);
}

function model(id: unknown, name: unknown, values: unknown = [], defaultValue?: unknown, isDefault?: unknown): Model | undefined {
  const key = string(id)?.trim();
  if (!key || key.length > 200 || /[\p{Cc}\p{Cs}]/u.test(key)) return;
  const label = string(name)?.replace(/[\p{Cc}\p{Cs}]/gu, "").trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, "");
  const efforts = [...new Set(array(values).map(effort).filter((level) => level !== undefined))];
  const defaultEffort = effort(defaultValue);
  return { id: key, name: label || key, efforts,
    ...(defaultEffort && efforts.includes(defaultEffort) ? { defaultEffort } : {}),
    ...(typeof isDefault === "boolean" ? { isDefault } : {}),
  };
}

class Refused extends Error {
  readonly code: unknown;

  constructor(code: unknown) {
    super("Model discovery request failed");
    this.code = code;
  }
}

/** The CLI's environment with its stored key, as agent-stdio gives it to a run; the key's values to keep out of the output. */
function cliEnvironment() {
  const env = { ...process.env, BROWSER: "/bin/false" } as NodeJS.ProcessEnv;
  let secrets: string[] = [];
  if (env.OWNBOT_AGENT_KEY_ENV && existsSync(KEY_FILE)) {
    const stored = readFileSync(KEY_FILE, "utf8");
    const keyed = agentKeyEnvironment(env.OWNBOT_AGENT_KEY_ENV, stored);
    secrets = Object.values(keyed);
    if (keyed[OPENCODE_GO_KEY]) secrets.push(stored.trim());
    return { env: mergeAgentKeyEnvironment(env, keyed), secrets };
  }
  return { env, secrets };
}

function peer(protocol: Protocol, cli: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(cli, args, { env, stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map<string | number, (frame?: Row) => void>();
  const configs = new Map<string, Row[]>();
  let sequence = 0;
  let bytes = 0;
  let closed = false;
  const lines = createInterface({ input: child.stdout });
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  function finish() {
    if (closed) return;
    closed = true;
    lines.close();
    clearTimeout(timeout);
    for (const settle of pending.values()) settle();
  }
  function abort() {
    finish();
    clearTimeout(exitTimer);
    child.kill("SIGKILL");
    child.stdout.destroy();
  }
  const timeout = setTimeout(abort, 55_000);
  child.on("error", abort);
  child.on("close", () => {
    clearTimeout(exitTimer);
    finish();
  });
  child.stdin.on("error", abort);
  lines.on("error", abort);
  child.stdout.prependListener("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > (protocol === "codex" ? 12 : 32) * 1024 * 1024) abort();
  });
  const send = (frame: Row) => child.stdin.write(`${JSON.stringify(frame)}\n`);
  const rpc = (frame: Row) => send(protocol === "acp" || protocol === "muse" ? { jsonrpc: "2.0", ...frame } : frame);
  lines.on("line", (line) => {
    let frame: Row;
    try { frame = row(JSON.parse(line)); } catch { return; }
    if (closed) return;
    if (frame.method === "session/update") {
      const params = row(frame.params);
      const update = row(params.update);
      if (typeof params.sessionId === "string" && update.sessionUpdate === "config_option_update" && configs.size < 16) {
        configs.set(params.sessionId, rows(update.configOptions));
      }
    }
    if (typeof frame.method === "string" && (typeof frame.id === "number" || typeof frame.id === "string")) {
      rpc({ id: frame.id, error: { code: -32601, message: "Method not found" } });
    } else if (protocol === "claude" && frame.type === "control_request") {
      send({ type: "control_response", response: { subtype: "error", request_id: frame.request_id, error: "Unsupported request" } });
    } else if (protocol === "claude" && frame.type === "control_response") {
      const response = row(frame.response);
      if (typeof response.request_id === "string") pending.get(response.request_id)?.(response);
    } else if ((protocol !== "pi" || frame.type === "response") && (typeof frame.id === "number" || typeof frame.id === "string")) {
      pending.get(frame.id)?.(frame);
    }
  });
  return {
    abort,
    close() {
      if (closed) return;
      finish();
      exitTimer = setTimeout(abort, CLI_EXIT_GRACE_MS);
      // Closing readline pauses stdout. Keep draining while the provider shuts down.
      child.stdout.resume();
      child.stdin.end();
    },
    configs, notify: (method: string) => rpc({ method }),
    request(method: string, params: Row = {}, wait = 40_000): Promise<Row> {
      if (closed) return Promise.reject(new Refused(undefined));
      const id = protocol === "pi" || protocol === "claude" ? `ownbot-${++sequence}` : ++sequence;
      return new Promise((resolve, reject) => {
        const settle = (frame?: Row) => {
          clearTimeout(timer);
          pending.delete(id);
          if (!frame || frame.error !== undefined || frame.success === false || frame.subtype === "error") {
            reject(new Refused(row(frame?.error).code));
          } else {
            resolve(row(frame.result ?? frame.data ?? frame.response));
          }
        };
        const timer = setTimeout(settle, wait);
        pending.set(id, settle);
        if (protocol === "pi") send({ type: method, id, ...params });
        else if (protocol === "claude") send({ type: "control_request", request_id: id, request: { subtype: method, ...params } });
        else rpc({ id, method, params });
      });
    },
  };
}

type Peer = ReturnType<typeof peer>;

async function codexModels(cli: Peer, secrets: string[]): Promise<Model[]> {
  const deadline = performance.now() + 24_000;
  const remaining = () => {
    const wait = deadline - performance.now();
    if (wait <= 0) throw new Refused(undefined);
    return wait;
  };
  await cli.request("initialize", {
    clientInfo, capabilities: { experimentalApi: true, requestAttestation: false },
  }, remaining());
  cli.notify("initialized");

  const catalog = new Map<string, Model>();
  const visited = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 30; page++) {
    const result = await cli.request("model/list", { cursor, limit: 64, includeHidden: true }, remaining());
    if (!Array.isArray(result.data)) throw new Refused(undefined);
    for (const entry of rows(result.data)) {
      const efforts = rows(entry.supportedReasoningEfforts).map(({ reasoningEffort }) => reasoningEffort);
      const label = string(entry.displayName);
      const safeName = label && safeCodexLabel(label, secrets) ? label : undefined;
      const mapped = model(entry.model, safeName, efforts, entry.defaultReasoningEffort, entry.isDefault)
        ?? model(entry.id, safeName, efforts, entry.defaultReasoningEffort, entry.isDefault);
      if (!mapped || !safeCodexLabel(mapped.id, secrets)) continue;
      if (!safeCodexLabel(mapped.name, secrets)) mapped.name = mapped.id;

      const previous = catalog.get(mapped.id);
      if (previous) {
        mapped.name = mapped.name === mapped.id ? previous.name : mapped.name;
        mapped.efforts = [...new Set([...previous.efforts, ...mapped.efforts])];
        mapped.defaultEffort ??= previous.defaultEffort;
        mapped.isDefault = previous.isDefault === true ? true : mapped.isDefault ?? previous.isDefault;
      }
      if (previous || catalog.size < MAX_MODELS) catalog.set(mapped.id, mapped);
    }
    const next = result.nextCursor;
    if (next == null || next === "") return [...catalog.values()];
    if (typeof next !== "string" || visited.has(next)) throw new Refused(undefined);
    if (catalog.size === MAX_MODELS) return [...catalog.values()];
    visited.add(next);
    cursor = next;
  }
  throw new Refused(undefined);
}

function safeCodexLabel(label: string, secrets: string[]) {
  return publicLabel(label, secrets) && redactCliOutput(label) === label;
}

function publicLabel(label: string, secrets: string[]) {
  return !TOKEN.test(label) && !secrets.some((secret) => secret && label.includes(secret));
}

function acpSetup(setup: Row, cli: Peer) {
  const sessionId = string(setup.sessionId);
  if (!sessionId) throw new Refused(undefined);
  const config = cli.configs.get(sessionId) ?? rows(setup.configOptions);
  const listed = row(setup.models);
  const available = rows(listed.availableModels);
  const modelOptions = acpSelectOptions(config, "model");
  const modelOption = modelOptions.find((option) => option.id === "model")
    ?? modelOptions.find((option) => option.choices.some((variant) => available.some((entry) => entry.modelId === variant.value)))
    ?? modelOptions[0];
  const variants = modelOption?.choices ?? [];
  const grouped = available.length > 0 && variants.length > 0
    && !available.some((entry) => row(entry._meta).supportsReasoningEffort !== undefined || row(entry._meta).reasoningEfforts !== undefined)
    && (variants.length !== available.length || variants.some((variant) => !available.some((entry) => entry.modelId === variant.value)));
  return {
    sessionId, config,
    entries: (!available.length || grouped ? variants.map((entry): Row => ({ modelId: entry.value, name: entry.name })) : available),
    current: string(grouped ? modelOption?.current : listed.currentModelId ?? modelOption?.current),
  };
}

async function acpModels(cli: Peer, env: NodeJS.ProcessEnv) {
  const init = await cli.request("initialize", { protocolVersion: 1, clientInfo, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
  const open = (timeout?: number) => cli.request("session/new", { cwd: "/workspace", mcpServers: [] }, timeout);
  const setup = await open().catch(async (error: unknown) => {
    if (!(error instanceof Refused) || error.code !== -32000 || !env.GEMINI_API_KEY
      || !rows(init.authMethods).some((method) => method.id === "gemini-api-key")) throw error;
    await cli.request("authenticate", { methodId: "gemini-api-key" });
    return open();
  });
  let probe = acpSetup(setup, cli);
  const settleMs = Number(env.OWNBOT_MODEL_CATALOG_SETTLE_MS);
  if (Number.isInteger(settleMs) && settleMs > 0 && settleMs <= 5_000) {
    await delay(settleMs);
    probe = acpSetup(setup, cli);
    const repeated = await open(5000).then((result) => acpSetup(result, cli)).catch(() => undefined);
    if (repeated && repeated.entries.length >= probe.entries.length) probe = repeated;
  }

  const { config, current, sessionId } = probe;
  const selectors = acpSelectOptions(config, "model");
  const findSelector = (value: string) => selectors.find((option) => option.choices.some((choice) => choice.value === value));
  const currentSelector = current ? findSelector(current) : undefined;
  const deadline = Date.now() + 8_000;
  let changed = false;
  const models: Array<Model | undefined> = [];
  try {
    for (const entry of probe.entries.slice(0, MAX_MODELS)) {
      const id = string(entry.modelId);
      if (!id) continue;
      const metadata = row(entry._meta);
      const advertised = metadata.reasoningEfforts ?? entry.supportedReasoningEfforts;
      let values: string[];
      let defaultValue: unknown;
      if (metadata.supportsReasoningEffort === false) {
        models.push(model(id, entry.name, [], undefined, id === current));
        continue;
      }
      if (Array.isArray(advertised)) {
        values = acpReasoningValues(advertised);
        defaultValue = metadata.reasoningEffort ?? entry.defaultReasoningEffort;
      } else {
        let options = id === current && !changed ? config : [];
        // A session-wide selector describes only the model selected on that session.
        if (current && (id !== current || changed) && Date.now() < deadline) {
          const option = findSelector(id);
          if (option && currentSelector?.id === option.id) {
            changed = true;
            const previous = cli.configs.get(sessionId);
            const updated = await cli.request("session/set_config_option", { sessionId, configId: option.id, value: id }, 1000).catch(() => ({}));
            const response = row(updated).configOptions;
            options = acpConfigAfterChange(Array.isArray(response) ? rows(response) : undefined, previous, cli.configs.get(sessionId)) ?? [];
          }
        }
        const thought = acpSelectOptions(options, ...ACP_REASONING_CATEGORIES)[0];
        values = thought?.choices.map((choice) => choice.value) ?? [];
        defaultValue = thought?.current;
      }
      models.push(model(id, entry.name, values.map(acpThinkingLevel), acpThinkingLevel(defaultValue), id === current));
    }
  } finally {
    if (changed && currentSelector) {
      await cli.request("session/set_config_option", { sessionId, configId: currentSelector.id, value: current }, 1500);
    }
  }
  return models;
}

async function piModels(cli: Peer, env: NodeJS.ProcessEnv) {
  const state = await cli.request("get_state");
  const listed = await cli.request("get_available_models");
  const active = row(state.model);
  const models: Array<Model | undefined> = [];
  const deadline = Date.now() + 12_000;
  let canReadLevels = true;
  for (const entry of rows(listed.models).slice(0, MAX_MODELS)) {
    const provider = string(entry.provider);
    const id = string(entry.id);
    if (!provider || !id || (env.OWNBOT_PI_PROVIDER && provider !== env.OWNBOT_PI_PROVIDER)
      || (provider === "openrouter" && id.endsWith(":batch"))) continue;
    const isDefault = active.provider === provider && active.id === id;
    let levels: unknown;
    if (entry.reasoning === true && canReadLevels && Date.now() < deadline) {
      const selected = await cli.request("set_model", { provider, modelId: id }, 1000).then(() => true, () => false);
      if (selected) {
        const advertised = await cli.request("get_available_thinking_levels", {}, 1000).catch(() => undefined);
        canReadLevels = Array.isArray(advertised?.levels);
        levels = advertised?.levels;
      }
    }
    models.push(model(`${provider}/${id}`, entry.name, array(levels).map(piEffort), isDefault ? piEffort(state.thinkingLevel) : undefined, isDefault));
  }
  return models;
}

async function list(cli: Peer, protocol: Protocol, env: NodeJS.ProcessEnv, secrets: string[]) {
  switch (protocol) {
    case "codex": return codexModels(cli, secrets);
    case "acp": return acpModels(cli, env);
    case "pi": return piModels(cli, env);
    case "claude": {
      const init = await cli.request("initialize", { sdkMcpServers: [] });
      return rows(init.models).map((entry) => model(entry.resolvedModel ?? entry.value, entry.displayName,
        entry.supportsEffort === false ? [] : entry.supportedEffortLevels, undefined, entry.value === "default" ? true : undefined));
    }
    case "muse": {
      await cli.request("initialize", { clientInfo, capabilities: { experimentalApi: true } });
      cli.notify("initialized");
      const catalog = await cli.request("model/list");
      if (catalog.providerId !== "meta") throw new Refused(undefined);
      return rows(catalog.models).filter((entry) => entry.providerId === "meta")
        .map((entry) => model(entry.modelId, entry.displayLabel, entry.variants, entry.defaultReasoningEffort, entry.isDefault));
    }
  }
}

async function main([protocol, cli, ...args]: string[]) {
  if (!cli || (protocol !== "acp" && protocol !== "codex" && protocol !== "claude" && protocol !== "pi" && protocol !== "muse")) {
    throw new Refused(undefined);
  }
  const { env, secrets } = cliEnvironment();
  // A run with the saved key lists the models that key reaches (agent-stdio.ts passes the same flags).
  const connection = peer(protocol, cli, protocol === "codex" && secrets.length ? [...CODEX_KEY_FLAGS, ...args] : args, env);
  try {
    const models = new Map<string, Model>();
    for (const entry of await list(connection, protocol, env, secrets)) {
      if (!entry || !publicLabel(entry.id, secrets) || !publicLabel(entry.name, secrets)) continue;
      const previous = models.get(entry.id);
      if (!previous || entry.efforts.length > previous.efforts.length) {
        models.set(entry.id, previous?.isDefault ? { ...entry, isDefault: true } : entry);
      } else if (entry.isDefault) {
        previous.isDefault = true;
      }
      if (models.size >= MAX_MODELS) break;
    }
    const result = ProviderModelsSchema.parse({ models: [...models.values()] });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    connection.abort();
    throw error;
  }
  connection.close();
}

if (import.meta.main) main(process.argv.slice(2)).catch(() => { process.exitCode = 1; });
