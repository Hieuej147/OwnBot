import type { ProviderProcess } from "@ownbot/adapter-kit";

/** Longest line a provider may write: anything longer ends the session (no unbounded buffer). */
const LINE_MAX_BYTES = 8 * 1024 * 1024;

/** The provider's stdout as parsed JSON lines; a line that is not JSON is skipped (CLI log noise). */
export async function* jsonLines(stdout: AsyncIterable<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stdout) {
    buffer += decoder.decode(chunk, { stream: true });
    if (buffer.length > LINE_MAX_BYTES) throw new Error("provider line too long");
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      try { yield JSON.parse(line) as unknown; } catch { /* not a protocol line */ }
    }
  }
}

export class RpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

type Message = { id?: string | number; method?: string; params?: unknown; result?: unknown; error?: { code?: number; message?: string } };

/**
 * A newline-delimited JSON-RPC peer over a provider process (Codex app-server writes no
 * "jsonrpc" field; `version` adds it for peers that require it). Requests from the provider go
 * to `onRequest`, whose result or RpcError is sent back; notifications go to `onNotification`.
 */
export function rpcPeer(process: ProviderProcess, handlers: {
  onRequest(method: string, params: unknown): Promise<unknown>;
  onNotification(method: string, params: unknown): void;
  version?: "2.0";
}) {
  const pending = new Map<string | number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let next = 0;
  const envelope = handlers.version ? { jsonrpc: handlers.version } : {};
  const send = (message: object) => process.write(`${JSON.stringify({ ...envelope, ...message })}\n`);
  let failure: Error | undefined;
  const closed = (async () => {
    try {
      for await (const raw of jsonLines(process.stdout)) {
        if (!raw || typeof raw !== "object") continue;
        const message = raw as Message;
        if (message.method !== undefined && message.id !== undefined) {
          const { id, method } = message;
          void handlers.onRequest(method, message.params).then(
            (result) => send({ id, result }),
            (error: unknown) => send({ id, error: error instanceof RpcError ? { code: error.code, message: error.message } : { code: -32603, message: "request failed" } }),
          ).catch(() => {});
        } else if (message.method !== undefined) {
          handlers.onNotification(message.method, message.params);
        } else if (message.id !== undefined) {
          const waiter = pending.get(message.id);
          pending.delete(message.id);
          if (message.error) waiter?.reject(new RpcError(message.error.code ?? -32603, message.error.message ?? "error"));
          else waiter?.resolve(message.result);
        }
      }
    } catch (error) {
      if (error instanceof Error) failure = error;
    }
    failure ??= new Error("provider exited");
    for (const waiter of pending.values()) waiter.reject(failure);
    pending.clear();
    return failure;
  })();
  return {
    closed,
    request<T>(method: string, params: unknown): Promise<T> {
      if (failure) return Promise.reject(failure);
      const id = ++next;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
        send({ id, method, params }).catch((error: Error) => { pending.delete(id); reject(error); });
      });
    },
    notify: (method: string, params?: unknown) => send(params === undefined ? { method } : { method, params }),
  };
}
