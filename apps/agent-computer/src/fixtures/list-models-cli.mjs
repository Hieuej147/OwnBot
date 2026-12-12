import { createInterface } from "node:readline";
import { createReadStream, writeFileSync, writeSync } from "node:fs";

const protocol = process.argv[2];
const eofReceipt = process.argv[3];
const send = (message) => writeSync(1, `${JSON.stringify(message)}\n`);
const rpc = (id, result) => send({ jsonrpc: "2.0", id, result });
const choice = (value) => ({ value, name: value });
const select = (id, category, currentValue, options) => ({ id, category, type: "select", currentValue, options });
let opening = 0;
let selected = "local";

process.stderr.write("private stderr: sensitive-token\n");
send({ type: "diagnostic", token: "sensitive-token" });
for await (const line of createInterface({ input: createReadStream("", { fd: 0, autoClose: false }) })) {
  const frame = JSON.parse(line);
  if (protocol === "claude") {
    if (frame.type !== "control_request" || frame.request.subtype !== "initialize") throw Error("Expected initialize");
    send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: {
      account: { token: "sensitive-token" },
      models: [{ value: "default", resolvedModel: "claude-sonnet-test", displayName: "Sonnet", supportedEffortLevels: ["low", "xhigh", "max"] },
        { value: "haiku", displayName: "Haiku", supportsEffort: false, supportedEffortLevels: ["high"] },
        { value: "probe", displayName: "sk-proj-secret1234567890" }],
    } } });
  } else if (protocol === "codex" || protocol === "loop") {
    if (frame.method === "initialize") rpc(frame.id, {});
    else if (frame.method === "model/list") {
      if (frame.params.cursor && frame.params.cursor !== "next") throw Error("Unexpected cursor");
      rpc(frame.id, frame.params.cursor && protocol === "codex" ? { data: [{ id: "small", displayName: "Small" }], nextCursor: null }
        : { data: [{ id: "entry", model: "actual-model", displayName: "Actual", isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: "none" }, { reasoningEffort: "high" }, { reasoningEffort: "max" }],
          defaultReasoningEffort: "high", token: "sensitive-token" }], nextCursor: "next" });
    }
  } else if (protocol === "acp") {
    const config = (current, listed) => [
      select("provider", "model", "service", [choice("service")]),
      select("model", "model", current, [{ group: "picked", name: "Picked", options: listed.map(choice) }]),
      select("reasoning", "thought_level", current === "local" ? "off" : "extra-high", [choice(current === "local" ? "off" : "extra-high")]),
    ];
    if (frame.method === "initialize") rpc(frame.id, { protocolVersion: 1 });
    else if (frame.method === "session/new") {
      if (frame.params.mcpServers.length) throw Error("Discovery cannot connect tools");
      opening++;
      rpc(frame.id, {
        sessionId: `probe-${opening}`, configOptions: config("local", opening === 1 ? ["local"] : ["local", "large"]),
        models: { currentModelId: "local", availableModels: opening === 1 ? [{ modelId: "local", name: "Local" }] : [] },
      });
    } else if (frame.method === "session/set_config_option") {
      if (frame.params.configId !== "model") throw Error("Wrong model option");
      rpc(frame.id, { configOptions: config(frame.params.value, ["local", "large"]) });
    }
  } else if (protocol === "pi") {
    let data;
    if (frame.type === "get_state") data = { model: { provider: "openrouter", id: "some/local" }, thinkingLevel: "off" };
    else if (frame.type === "get_available_models") data = { models: [
      { id: "some/local", provider: "openrouter", name: "Local", reasoning: true },
      { id: "some/large", provider: "openrouter", name: "Large", reasoning: true },
      { id: "some/bulk:batch", provider: "openrouter", name: "Bulk", reasoning: true },
      { id: "other", provider: "anthropic", name: "Other", reasoning: false },
    ] };
    else if (frame.type === "set_model") {
      if (frame.provider !== "openrouter") throw Error("Wrong model provider");
      selected = frame.modelId === "some/local" ? "local" : "large";
    } else if (frame.type === "get_available_thinking_levels") data = { levels: selected === "local" ? ["off", "low"] : ["high", "ultra"] };
    else throw Error("Unsupported Pi request");
    send({ type: "response", id: frame.id, success: true, data });
  } else if (protocol === "muse") {
    if (frame.method === "initialize") rpc(frame.id, {});
    else if (frame.method === "model/list") {
      rpc(frame.id, { providerId: "meta", models: [
        { providerId: "meta", modelId: "full", displayLabel: "Full", isDefault: true, defaultReasoningEffort: "none", variants: ["none", "xhigh", "max"] },
        { providerId: "meta", modelId: "legacy", displayLabel: "Legacy", variants: "unknown" },
        { providerId: "elsewhere", modelId: "private", displayLabel: "Private", variants: ["high"] },
      ] });
    }
  }
}
if (eofReceipt) {
  const diagnostic = `${"x".repeat(1023)}\n`;
  for (let i = 0; i < 1024; i++) writeSync(1, diagnostic);
  writeFileSync(eofReceipt, "stdin closed");
}
