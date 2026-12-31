import { GuardedHttpError, checkRemoteAgentEndpoint, guardedRequest, type Resolver } from "@ownbot/adapters";
import { BOT_DESCRIPTION_MAX_LENGTH, BOT_NAME_MAX_LENGTH, redactCliOutput, type RemoteAgentIdentity, type RemoteAgentTestResult } from "@ownbot/contracts";
import { z } from "zod";
import { enteredCredential, type RemoteAgentCredential, type RemoteAgentSettings } from "../env.ts";

/** Whole test, connection included. */
const REMOTE_AGENT_TEST_TIMEOUT_MS = 15_000;
/** The opening of the stream read before the request is closed. */
const OPENING_MAX_BYTES = 64 * 1024;
const OPENING_EVENTS = 3;
const AG_UI_EVENT_TYPE = /^[A-Z][A-Z0-9_]*$/u;

function probeBody() {
  const id = crypto.randomUUID();
  const conversationId = `ownbot-connection-test-${id}`;
  return JSON.stringify({
    threadId: conversationId,
    runId: `ownbot-connection-test-${crypto.randomUUID()}`,
    messages: [{ id, role: "user", content: "This is an automated connection test from OwnBot. Reply with one short word." }],
    tools: [],
    context: [],
    state: {},
    forwardedProps: { ownbot: { conversationId, purpose: "control" } },
  });
}

function credentialValue(credential?: RemoteAgentCredential) {
  return credential?.value.replace(/^(?:Bearer|Basic) /i, "");
}

/** Event types of complete `data:` lines, in order, each once. */
function eventTypes(text: string, secret: string | undefined): string[] {
  const types: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    try {
      const { type } = JSON.parse(trimmed.slice(5)) as { type?: unknown };
      if (typeof type === "string" && type.length <= 64 && AG_UI_EVENT_TYPE.test(type) && (!secret || !type.includes(secret)) && !types.includes(type)) types.push(type);
    } catch {
      // A partial or non-JSON line says nothing about the protocol.
    }
  }
  return types;
}

const INFO_BYTES = 16 * 1024;
const INFO_TIMEOUT_MS = 3_000;
const capabilities = z.object({
  identity: z.object({ name: z.string().optional(), description: z.string().optional(), version: z.string().optional() }).optional(),
  custom: z.object({ ownbot: z.object({ hostTools: z.array(z.string()).optional() }).optional() }).optional(),
  // A CopilotKit runtime's info lists its agents by id (RuntimeInfo.agents).
  agents: z.record(z.string(), z.unknown()).optional(),
});
const listedAgent = z.object({ name: z.string().optional(), description: z.string().optional() });

/** The runtime's only agent, or the one whose id is a segment of the endpoint path. */
function runtimeAgent(url: URL, agents: Record<string, unknown> | undefined) {
  const entries = Object.entries(agents ?? {});
  const segments = url.pathname.split("/");
  const listed = entries.length === 1 ? entries[0]?.[1] : entries.find(([id]) => id !== "" && segments.includes(id))?.[1];
  const parsed = listedAgent.safeParse(listed);
  return parsed.success ? parsed.data : undefined;
}

function cleanText(value: string | undefined, limit: number, credential?: RemoteAgentCredential) {
  if (!value) return undefined;
  const secret = credentialValue(credential);
  const safe = (secret ? value.replaceAll(secret, "") : value).replace(/<[^>]*>/gu, "")
    .replace(/\p{Bidi_Control}/gu, "").replace(/\s+/gu, " ").replace(/\p{Cc}/gu, "");
  return redactCliOutput(secret ? safe.replaceAll(secret, "") : safe)
    .trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "").trim() || undefined;
}

async function readIdentity(url: URL, allowPrivate: boolean, credential?: RemoteAgentCredential, resolve?: Resolver): Promise<RemoteAgentIdentity | undefined> {
  const info = new URL(url);
  info.pathname = info.pathname.replace(/\/+$/u, "") + "/info";
  info.search = "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), INFO_TIMEOUT_MS);
  try {
    const response = await guardedRequest({
      url: info.href, method: "GET", signal: controller.signal, allowPrivate,
      headers: { accept: "application/json", "user-agent": "OwnBot", ...(credential ? { [credential.header]: credential.value } : {}) },
      connectTimeoutMs: INFO_TIMEOUT_MS, idleTimeoutMs: INFO_TIMEOUT_MS, maxBodyBytes: INFO_BYTES,
      ...(resolve ? { resolve } : {}),
    });
    if (response.status !== 200) return undefined;
    const decoder = new TextDecoder();
    let body = "";
    for await (const chunk of response.body) body += decoder.decode(chunk, { stream: true });
    const parsed = capabilities.safeParse(JSON.parse(body + decoder.decode()));
    if (!parsed.success) return undefined;
    const { identity, custom, agents } = parsed.data;
    // The agent's own AG-UI identity wins; a runtime's agent list only fills in when it has none.
    const named = identity?.name || identity?.description ? identity : runtimeAgent(url, agents);
    const name = cleanText(named?.name, BOT_NAME_MAX_LENGTH, credential);
    const description = cleanText(named?.description, BOT_DESCRIPTION_MAX_LENGTH, credential);
    const version = cleanText(identity?.version, 64, credential);
    const hostTools = [...new Set(custom?.ownbot?.hostTools?.map((tool) => cleanText(tool, 64, credential))
      .filter((tool): tool is string => tool !== undefined))].slice(0, 32);
    if (!name && !description && !version && hostTools.length === 0) return undefined;
    return { ...(name ? { name } : {}), ...(description ? { description } : {}), ...(version ? { version } : {}),
      ...(hostTools.length ? { hostTools } : {}) };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/**
 * Dials a remote agent endpoint as a run would (the same static rules and guarded-http address
 * checks), posts one probe and reads only the opening of the stream, like OpenBot's connection
 * test. After a successful probe, read optional display metadata using the same dial rules.
 */
export async function testRemoteAgentConnection(input: {
  endpointUrl: string;
  settings: Pick<RemoteAgentSettings, "privateOrigins" | "credentials">;
  /** The credential to send; absent, the host's REMOTE_AGENT_CREDENTIALS entry for the origin. */
  credential?: RemoteAgentCredential;
  resolve?: Resolver;
  timeoutMs?: number;
}): Promise<RemoteAgentTestResult> {
  const verdict = checkRemoteAgentEndpoint(input.endpointUrl, input.settings.privateOrigins);
  if (!verdict.ok) return { ok: false, reason: verdict.reason };
  const url = new URL(verdict.url);
  const credential = input.credential ? enteredCredential(input.credential) : input.settings.credentials.get(url.origin);
  const controller = new AbortController();
  const timeoutMs = input.timeoutMs ?? REMOTE_AGENT_TEST_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await guardedRequest({
      url: verdict.url,
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        "user-agent": "OwnBot",
        ...(credential ? { [credential.header]: credential.value } : {}),
      },
      body: probeBody(),
      signal: controller.signal,
      allowPrivate: input.settings.privateOrigins.has(url.origin),
      connectTimeoutMs: timeoutMs,
      idleTimeoutMs: timeoutMs,
      maxBodyBytes: OPENING_MAX_BYTES,
      ...(input.resolve ? { resolve: input.resolve } : {}),
    });
    if (response.status === 401 || response.status === 403) return { ok: false, reason: "unauthorized", status: response.status };
    if (response.status < 200 || response.status > 299) return { ok: false, reason: "http_error", status: response.status };
    const decoder = new TextDecoder();
    let text = "";
    let events: string[] = [];
    const secret = credentialValue(credential);
    try {
      for await (const chunk of response.body) {
        text += decoder.decode(chunk, { stream: true });
        events = eventTypes(text, secret);
        if (events.length >= OPENING_EVENTS || events.includes("RUN_FINISHED") || events.includes("RUN_ERROR")) break;
      }
    } catch (error) {
      // The opening already read is enough; a stream cut after it still answered AG-UI.
      if (eventTypes(text, secret).length === 0) throw error;
      events = eventTypes(text, secret);
    }
    if (events.length === 0) return { ok: false, reason: "not_agui" };
    clearTimeout(timer);
    controller.abort();
    const identity = await readIdentity(url, input.settings.privateOrigins.has(url.origin), credential, input.resolve);
    return { ok: true, events, ...(identity ? { identity } : {}) };
  } catch (error) {
    if (controller.signal.aborted) return { ok: false, reason: "timeout" };
    if (!(error instanceof GuardedHttpError)) throw error;
    switch (error.failure) {
      case "address_not_allowed": return { ok: false, reason: "address_not_allowed" };
      case "connect_timeout": case "idle_timeout": return { ok: false, reason: "timeout" };
      case "redirect": case "unexpected_response": return { ok: false, reason: "http_error", ...(error.status ? { status: error.status } : {}) };
      case "too_large": return { ok: false, reason: "not_agui" };
      case "disconnected": return { ok: false, reason: "broken" };
      default: return { ok: false, reason: "unreachable" };
    }
  } finally {
    clearTimeout(timer);
    // Closes the probe run: the agent sees the client go away.
    controller.abort();
  }
}
