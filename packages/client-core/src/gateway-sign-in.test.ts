import { CLAUDE_SETUP_TOKEN_MAX_LENGTH, CODEX_DEVICE_VERIFICATION_URL, GATEWAY_API_KEY_MAX_LENGTH } from "@ownbot/contracts";
import { describe, expect, it } from "vitest";
import { gatewayAnswerPrompt, gatewayDeviceProviderName, gatewaySignInRow } from "./gateway-sign-in.ts";

const publicKey = "AAAA";
const text = (prompt: ReturnType<typeof gatewayAnswerPrompt>) =>
  prompt && prompt.instruction.before + (prompt.instruction.code ?? "") + (prompt.instruction.after ?? "");

describe("gateway sign-in text", () => {
  it.each([
    ["not_connected", true, "Not connected", "Connect"],
    ["ready", true, "Ready", "Reconnect"],
    ["connecting", true, "Connecting", "Resume sign-in"],
    ["needs_reconnect", true, "Needs reconnect", "Connect"],
    ["ready", false, "Ready", undefined],
  ] as const)("labels a %s row that can connect: %s", (state, canConnect, status, connectLabel) => {
    expect(gatewaySignInRow(state, canConnect)).toEqual({ status, connectLabel });
  });

  it("names the provider of a device sign-in", () => {
    expect(gatewayDeviceProviderName(CODEX_DEVICE_VERIFICATION_URL)).toBe("Codex");
    expect(gatewayDeviceProviderName("https://auth.kimi.com/device")).toBe("Kimi");
  });

  it("asks for the key each provider uses", () => {
    expect(gatewayAnswerPrompt({ kind: "device", url: CODEX_DEVICE_VERIFICATION_URL, code: "ABCD" }, "codex")).toBeUndefined();
    expect(gatewayAnswerPrompt(undefined)).toBeUndefined();
    const claude = gatewayAnswerPrompt({ kind: "claude_setup_token", publicKey }, "claude");
    expect(claude).toMatchObject({ field: "Claude setup token", submit: "Connect Claude", maxLength: CLAUDE_SETUP_TOKEN_MAX_LENGTH });
    expect(claude?.instruction.code).toBe("claude setup-token");
    expect(gatewayAnswerPrompt({ kind: "mistral_api_key", publicKey }, "mistral")).toMatchObject({ field: "Mistral API key", submit: "Connect Vibe" });
    expect(text(gatewayAnswerPrompt({ kind: "api_key", publicKey }, "pi"))).toBe("Paste a named model provider key in NAME=value format.");
    expect(text(gatewayAnswerPrompt({ kind: "api_key", publicKey }, "opencode"))).toBe("Paste your OpenCode Go API key.");
    expect(gatewayAnswerPrompt({ kind: "api_key", publicKey }, "copilot")).toMatchObject({ field: "OpenAI API key", maxLength: GATEWAY_API_KEY_MAX_LENGTH });
    expect(gatewayAnswerPrompt({ kind: "api_key", publicKey }, "antigravity")?.field).toBe("Gemini API key");
    expect(gatewayAnswerPrompt({ kind: "api_key", publicKey }, "openrouter")).toMatchObject({ field: "OpenRouter API key", submit: "Connect OpenRouter" });
  });
});
