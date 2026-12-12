import { GuardedHttpError, checkRemoteAgentEndpoint, guardedRequest, type Resolver } from "@ownbot/adapters";
import type { RemoteAgentTestResult } from "@ownbot/contracts";
import type { RemoteAgentCredential, RemoteAgentSettings } from "../env.ts";

/** Whole test, connection included. */
const REMOTE_AGENT_TEST_TIMEOUT_MS = 15_000;
/** The opening of the stream read before the request is closed. */
const OPENING_MAX_BYTES = 64 * 1024;
const OPENING_EVENTS = 3;

function probeBody() {
  const id = crypto.randomUUID();
  return JSON.stringify({
    threadId: `ownbot-connection-test-${id}`,
    runId: `ownbot-connection-test-${crypto.randomUUID()}`,
    messages: [{ id, role: "user", content: "This is an automated connection test from OwnBot. Reply with one short word." }],
    tools: [],
    context: [],
    state: {},
    forwardedProps: {},
  });
}

/** Event types of complete `data:` lines, in order, each once. */
function eventTypes(text: string): string[] {
  const types: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    try {
      const { type } = JSON.parse(trimmed.slice(5)) as { type?: unknown };
      if (typeof type === "string" && type.length <= 64 && !types.includes(type)) types.push(type);
    } catch {
      // A partial or non-JSON line says nothing about the protocol.
    }
  }
  return types;
}

/**
 * Dials a remote agent endpoint as a run would (the same static rules and guarded-http address
 * checks), posts one probe and reads only the opening of the stream, like OpenBot's connection
 * test. Never returns what the remote sent beyond event type names.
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
  const credential = input.credential ?? input.settings.credentials.get(url.origin);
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
    try {
      for await (const chunk of response.body) {
        text += decoder.decode(chunk, { stream: true });
        events = eventTypes(text);
        if (events.length >= OPENING_EVENTS || events.includes("RUN_FINISHED") || events.includes("RUN_ERROR")) break;
      }
    } catch (error) {
      // The opening already read is enough; a stream cut after it still answered AG-UI.
      if (eventTypes(text).length === 0) throw error;
      events = eventTypes(text);
    }
    return events.length > 0 ? { ok: true, events } : { ok: false, reason: "not_agui" };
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
