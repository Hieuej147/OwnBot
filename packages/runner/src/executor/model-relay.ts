import { AGENT_STDIO_MAX_CHUNK, type AgentStdioSession } from "@ownbot/adapter-kit";
import { MODEL_REQUEST_MAX_BYTES, type AgentStdioOutput } from "@ownbot/contracts";
import type { openModelGateway } from "./model-gateway.ts";

type RelayFrame = Extract<AgentStdioOutput, { type: "model_request" | "model_ack" | "model_cancel" }>;
type Pending = { abort: AbortController; ack?: () => void };
type Forward = Awaited<ReturnType<typeof openModelGateway>>["forward"];
const MAX_PENDING = 8;

export function modelRelay(transport: AgentStdioSession, forward: Forward) {
  const pending = new Map<number, Pending>();
  const send = transport.answerModel?.bind(transport);
  async function serve(request: Extract<RelayFrame, { type: "model_request" }>, entry: Pending) {
    const signal = entry.abort.signal;
    const body = request.body ? Buffer.from(request.body, "base64") : undefined;
    if (body && body.length > MODEL_REQUEST_MAX_BYTES) throw new Error("Inference request too large");
    const response = await forward({ ...request, body, signal });
    const headers = Object.fromEntries(["content-type", "retry-after"].flatMap((name) => {
      const value = response.headers.get(name);
      return value && value.length <= 1024 ? [[name, value]] : [];
    }));
    await send!({ type: "model_head", id: request.id, status: response.status, headers });
    if (response.body) {
      for await (const bytes of response.body) {
        for (let offset = 0; offset < bytes.length; offset += AGENT_STDIO_MAX_CHUNK) {
          const chunk = bytes.subarray(offset, offset + AGENT_STDIO_MAX_CHUNK);
          const acknowledged = new Promise<void>((resolve) => { entry.ack = resolve; });
          signal.throwIfAborted();
          await send!({ type: "model_data", id: request.id, data: Buffer.from(chunk).toString("base64") });
          await acknowledged;
          entry.ack = undefined;
        }
      }
    }
    signal.throwIfAborted();
    await send!({ type: "model_end", id: request.id, failed: false });
  }
  return {
    accept(frame: RelayFrame) {
      const entry = pending.get(frame.id);
      if (frame.type === "model_ack") { entry?.ack?.(); return; }
      if (frame.type === "model_cancel") { entry?.abort.abort(); entry?.ack?.(); return; }
      if (!send || entry || pending.size >= MAX_PENDING) { transport.stop(); return; }
      const next: Pending = { abort: new AbortController() };
      pending.set(frame.id, next);
      void serve(frame, next).catch(async () => {
        if (!next.abort.signal.aborted) await send({ type: "model_end", id: frame.id, failed: true });
      }).catch(() => transport.stop()).finally(() => pending.delete(frame.id));
    },
    close() {
      for (const entry of pending.values()) { entry.abort.abort(); entry.ack?.(); }
    },
  };
}
