import type { BotRuntime } from "../../api/bots";
import type { ProviderId, ProviderSetting } from "@ownbot/contracts";
import { ApiError } from "../../api/client";

export type RuntimeKind = BotRuntime["kind"];

export const RUNTIME_OPTIONS: readonly { value: RuntimeKind; label: string }[] = [
  { value: "agui_remote", label: "External AG-UI agent" },
  { value: "cli", label: "Provider CLI" },
];

/** The runtime the editor's fields describe; the URL is sent as typed (trimmed), the server checks it. */
export function runtimeOf(kind: RuntimeKind, endpointUrl: string, provider: ProviderId | null = null,
  secret: { secretId: string; secretHeader: string } | null = null): BotRuntime {
  // No secret named: the server stores none (a runtime is replaced whole).
  if (kind === "agui_remote") return { kind, endpointUrl: endpointUrl.trim(), ...(secret ?? {}) };
  return { kind, provider };
}

/**
 * Providers a new bot can pick: the ready ones. When the host reports every
 * provider unavailable it has no provider service to ask (no supervisor), so it cannot tell which
 * work and lists them all; undefined while the list loads.
 */
export function creatableProviders(providers: readonly Pick<ProviderSetting, "id" | "status">[] | undefined): { ids: ProviderId[]; known: boolean } | undefined {
  if (!providers) return undefined;
  if (providers.every((entry) => entry.status === "unavailable")) return { ids: providers.map((entry) => entry.id), known: false };
  return { ids: providers.filter((entry) => entry.status === "ready").map((entry) => entry.id), known: true };
}

export function sameRuntime(a: BotRuntime, b: BotRuntime): boolean {
  if (a.kind === "agui_remote") {
    return b.kind === a.kind && a.endpointUrl === b.endpointUrl &&
      (a.secretId ?? null) === (b.secretId ?? null) && (a.secretHeader ?? null) === (b.secretHeader ?? null);
  }
  return b.kind === a.kind && a.provider === b.provider;
}

/**
 * Why the server refused an endpoint URL (packages/adapters endpoint-url EndpointUrlRefusal), in
 * words for the bot owner. Fixed text: nothing of the server's answer but the reason code is shown.
 */
const ENDPOINT_URL_REASONS: ReadonlyMap<string, string> = new Map([
  ["too_long", "This URL is too long."],
  ["invalid_url", "Enter a full URL, like https://agent.example.com/."],
  ["scheme_not_allowed", "Use an https:// URL. A plain http:// address works only when the server's operator allows it."],
  ["credentials_not_allowed", "Leave the user name and password out of the URL: put the key in the Key field."],
  ["fragment_not_allowed", "Remove the part of the URL after #."],
  ["address_not_allowed", "This address is on a private network or can never be called. The server's operator can allow a local agent."],
  ["origin_not_allowed", "The server's operator has not allowed this address. Ask them to add its origin."],
]);

const ENDPOINT_URL_FALLBACK = "The server refused this URL.";

/** The words for an endpoint refusal code; undefined for another code. */
export function endpointUrlReason(reason: string): string | undefined {
  return ENDPOINT_URL_REASONS.get(reason);
}

/** The message to show under the URL field for a failed save; null when the failure is not about the URL. */
export function endpointUrlError(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.status !== 400) return null;
  const body = error.body as { error?: unknown; reason?: unknown } | null;
  if (body?.error !== "invalid_endpoint_url") return null;
  return (typeof body.reason === "string" ? ENDPOINT_URL_REASONS.get(body.reason) : undefined) ?? ENDPOINT_URL_FALLBACK;
}
