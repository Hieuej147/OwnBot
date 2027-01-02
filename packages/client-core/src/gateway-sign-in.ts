import {
  CLAUDE_SETUP_TOKEN_MAX_LENGTH, CODEX_DEVICE_VERIFICATION_URL, GATEWAY_API_KEY_MAX_LENGTH, PROVIDER_NAMES,
  type GatewaySignInFlow, type ProviderId, type WorkspaceProvider,
} from "@ownbot/contracts";

type GatewayState = NonNullable<WorkspaceProvider["gatewaySignIn"]>["state"];

/** What the web and the phone show for a gateway sign-in row. */
export function gatewaySignInRow(state: GatewayState, canConnect: boolean) {
  return {
    status: state === "connecting" ? "Connecting" : state === "ready" ? "Ready" : state === "not_connected" ? "Not connected" : "Needs reconnect",
    connectLabel: canConnect ? state === "ready" ? "Reconnect" : state === "connecting" ? "Resume sign-in" : "Connect" : undefined,
  };
}

export const gatewayDeviceProviderName = (url: string) => url === CODEX_DEVICE_VERIFICATION_URL ? "Codex" : "Kimi";

/** One instruction line; `code` is shown as literal text between `before` and `after`. */
export type GatewayInstruction = { before: string; code?: string; after?: string };

/** The prompt for a flow that asks for a pasted key or Claude setup token; undefined for device sign-in. */
export function gatewayAnswerPrompt(challenge: GatewaySignInFlow["challenge"], provider?: ProviderId) {
  if (!challenge || challenge.kind === "device") return;
  const mistral = challenge.kind === "mistral_api_key";
  const apiKey = mistral || challenge.kind === "api_key";
  const providerName = mistral ? "Mistral" : provider ? PROVIDER_NAMES[provider] : "Provider";
  const keyName = provider === "copilot" ? "OpenAI API key" : provider === "antigravity" ? "Gemini API key" : providerName + " API key";
  const instruction: GatewayInstruction = mistral ? { before: "Paste your personal ", code: "MISTRAL_API_KEY", after: "." }
    : provider === "pi" ? { before: "Paste a named model provider key in ", code: "NAME=value", after: " format." }
    : apiKey ? { before: `Paste your ${provider === "opencode" ? "OpenCode Go API key" : keyName}.` }
    : { before: "Run ", code: "claude setup-token", after: " on your machine and paste the token here." };
  return {
    instruction,
    field: apiKey ? keyName : "Claude setup token",
    submit: `Connect ${mistral ? "Vibe" : apiKey ? providerName : "Claude"}`,
    maxLength: apiKey ? GATEWAY_API_KEY_MAX_LENGTH : CLAUDE_SETUP_TOKEN_MAX_LENGTH,
  };
}
