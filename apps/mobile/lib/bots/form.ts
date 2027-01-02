import { remoteAgentProfile } from "@ownbot/client-core";
import { PROVIDER_NAMES, REMOTE_AGENT_DEFAULT_SECRET_HEADER, type BotRecord, type ProviderId, type RemoteAgentIdentity, type UpdateBotBody } from "@ownbot/contracts";
import { HostResponseError } from "../api/json";

export function botProviderOptions(offered: readonly ProviderId[], current: ProviderId | null, workspaceCatalogLoaded: boolean) {
  const options = offered.map((value) => ({ value, label: PROVIDER_NAMES[value] }));
  if (current && !offered.includes(current)) {
    options.unshift({ value: current, label: `${PROVIDER_NAMES[current]}${workspaceCatalogLoaded ? " (unavailable)" : ""}` });
  }
  return options;
}

/** What the bot form edits. Empty text stands for "use the default". */
export interface BotForm {
  name: string; title: string; description: string; instructions: string;
  kind: BotRecord["runtime"]["kind"];
  provider: ProviderId | null; modelId: string; thinkingLevel: NonNullable<BotRecord["thinkingLevel"]> | "";
  endpointUrl: string; secretId: string | null; secretHeader: string;
  showReasoning: boolean; richUi: NonNullable<BotRecord["richUi"]>; remoteFilesInPages: boolean;
  busyMessageMode: NonNullable<BotRecord["busyMessageMode"]> | ""; voice: string;
}

export function botForm(bot?: BotRecord): BotForm {
  const remote = bot?.runtime.kind === "agui_remote" ? bot.runtime : undefined;
  return {
    name: bot?.name ?? "", title: bot?.title ?? "", description: bot?.description ?? "", instructions: bot?.instructions ?? "",
    kind: bot?.runtime.kind ?? "cli", provider: bot?.runtime.kind === "cli" ? bot.runtime.provider : null,
    modelId: bot?.modelId ?? "", thinkingLevel: bot?.thinkingLevel ?? "",
    endpointUrl: remote?.endpointUrl ?? "", secretId: remote?.secretId ?? null, secretHeader: remote?.secretHeader ?? REMOTE_AGENT_DEFAULT_SECRET_HEADER,
    showReasoning: bot?.reasoningDisplay !== "off", richUi: bot?.richUi ?? "auto", remoteFilesInPages: bot?.remoteFilesInPages ?? true,
    busyMessageMode: bot?.busyMessageMode ?? "", voice: bot?.voice ?? "",
  };
}

function origin(url: string) {
  try { return new URL(url.trim()).origin; } catch { return undefined; }
}

/** A saved key follows the bot only while the address stays on the origin it was saved for. */
export function keepsKey(saved: BotForm, form: BotForm) {
  return form.secretId !== null && form.secretId === saved.secretId && origin(form.endpointUrl) !== undefined
    && origin(form.endpointUrl) === origin(saved.endpointUrl);
}

/** A passing connection test, with the address, key header and key it ran with. */
export interface AgentTest {
  endpointUrl: string; secretHeader: string; keyText: string; identity: RemoteAgentIdentity | undefined;
}

/**
 * A new external agent names itself: the form to create it with, once a test of the address and
 * key in the form now has passed. Text typed for a provider bot is not sent.
 */
export function testedAgentForm(form: BotForm, keyText: string, test: AgentTest | undefined): BotForm | undefined {
  if (!test || test.endpointUrl !== form.endpointUrl.trim() || test.secretHeader !== form.secretHeader || test.keyText !== keyText) return undefined;
  const { name, description } = remoteAgentProfile(test.endpointUrl, test.identity);
  return { ...form, name, description, title: "", instructions: "", modelId: "" };
}

export function botBody(form: BotForm) {
  const remote = form.kind === "agui_remote";
  return {
    name: form.name.trim(), title: form.title.trim(), description: form.description, instructions: form.instructions,
    runtime: remote
      ? { kind: "agui_remote" as const, endpointUrl: form.endpointUrl.trim(),
        ...(form.secretId ? { secretId: form.secretId, secretHeader: form.secretHeader.trim() } : {}) }
      : { kind: "cli" as const, provider: form.provider! },
    modelId: form.modelId.trim() || null,
    // A remote agent keeps its own thinking level: the server accepts only null for one.
    thinkingLevel: remote ? null : form.thinkingLevel || null,
    reasoningDisplay: form.showReasoning ? "on" as const : "off" as const, richUi: form.richUi, remoteFilesInPages: form.remoteFilesInPages,
    busyMessageMode: form.busyMessageMode || null, voice: form.voice.trim() || null,
  };
}

/** Only the changed fields, so a save from another client is not overwritten by this form's older copy. */
export function botPatch(saved: BotForm, form: BotForm): UpdateBotBody {
  const before: Record<string, unknown> = botBody(saved);
  return Object.fromEntries(Object.entries(botBody(form)).filter(([key, value]) => JSON.stringify(before[key]) !== JSON.stringify(value)));
}

export function formProblem(form: BotForm): string | undefined {
  if (!form.name.trim()) return "Enter a name.";
  if (form.kind === "cli" && !form.provider) return "Choose a provider to run this bot.";
  if (form.kind === "agui_remote" && !form.endpointUrl.trim()) return "Enter the agent's address.";
  return undefined;
}

const endpointProblems: Readonly<Record<string, string>> = {
  too_long: "This address is too long.",
  invalid_url: "Enter a full address, such as https://agent.example.com/.",
  scheme_not_allowed: "Use an https:// address. Plain http:// works only when the host's operator allows it.",
  credentials_not_allowed: "Leave the user name and password out of the address. Put the key in the Key field.",
  fragment_not_allowed: "Remove the part of the address after #.",
  address_not_allowed: "This address is on a private network or can never be called. The host's operator can allow a local agent.",
  origin_not_allowed: "The host's operator has not allowed this address.",
};
const testProblems: Readonly<Record<string, string>> = {
  timeout: "The agent did not answer in time.", unreachable: "Could not reach the agent.",
  unauthorized: "The agent refused the key.", http_error: "The agent returned an error.",
  not_agui: "This address did not answer as an AG-UI agent.", broken: "The agent's answer ended early.",
  secret_unavailable: "The saved key is not available. Enter it again.",
};

export function agentProblem(reason: string | undefined) {
  return (reason && (endpointProblems[reason] ?? testProblems[reason])) ?? "OwnBot refused this address.";
}

export function saveProblem(cause: unknown) {
  if (cause instanceof HostResponseError && cause.code === "invalid_endpoint_url") return agentProblem(cause.reason);
  if (cause instanceof HostResponseError && cause.status === 403) return "You do not have permission to change this.";
  if (cause instanceof HostResponseError && cause.status === 404) return "This no longer exists, or you cannot open it.";
  return "Could not save. Check your connection and try again.";
}
