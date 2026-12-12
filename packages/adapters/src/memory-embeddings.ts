import { MEMORY_EMBEDDING_MAX_DIMENSION } from "@ownbot/adapter-kit";

export interface MemoryEmbeddingSettings {
  endpoint: string;
  apiKey: string | undefined;
  modelId: string;
  dimension: number;
}

export function readMemoryEmbeddingSettings(source: Record<string, string | undefined>): MemoryEmbeddingSettings | undefined {
  const base = source.SEMANTIC_MEMORY_EMBEDDINGS_URL?.trim();
  const modelId = source.SEMANTIC_MEMORY_EMBEDDINGS_MODEL?.trim();
  const rawDimension = source.SEMANTIC_MEMORY_EMBEDDINGS_DIMENSION?.trim();
  if (!base || !modelId || !rawDimension) return undefined;
  const dimension = /^\d+$/.test(rawDimension) ? Number(rawDimension) : 0;
  if (!Number.isInteger(dimension) || dimension < 1 || dimension > MEMORY_EMBEDDING_MAX_DIMENSION) {
    throw new Error(`SEMANTIC_MEMORY_EMBEDDINGS_DIMENSION must be between 1 and ${MEMORY_EMBEDDING_MAX_DIMENSION}`);
  }
  const endpoint = URL.parse(base);
  if (!endpoint || !["https:", "http:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("Invalid SEMANTIC_MEMORY_EMBEDDINGS_URL");
  }
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, "") + "/embeddings";
  return { endpoint: endpoint.href, apiKey: source.SEMANTIC_MEMORY_EMBEDDINGS_API_KEY?.trim() || undefined, modelId, dimension };
}

export interface MemoryEmbedder {
  readonly host: string;
  readonly modelId: string;
  readonly dimension: number;
  embed(text: string, signal?: AbortSignal): Promise<number[]>;
}

export class MemoryEmbeddingError extends Error {
  constructor(readonly reason: "request" | "timeout" | "http" | "invalid_response") {
    super(`Memory embedding failed (${reason})`);
    this.name = "MemoryEmbeddingError";
  }
}

export function createMemoryEmbedder(settings: MemoryEmbeddingSettings, options: { fetch?: typeof fetch; timeoutMs?: number } = {}): MemoryEmbedder {
  const { endpoint, apiKey, modelId, dimension } = settings;
  const send = options.fetch ?? fetch;
  return {
    host: new URL(endpoint).hostname,
    modelId,
    dimension,
    async embed(text, signal) {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 10_000);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await send(endpoint, {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
          body: JSON.stringify({ model: modelId, input: text }),
          signal: requestSignal,
        });
      } catch {
        signal?.throwIfAborted();
        throw new MemoryEmbeddingError(timeout.aborted ? "timeout" : "request");
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new MemoryEmbeddingError("http");
      }
      let data: unknown;
      try {
        data = await response.json();
      } catch {
        signal?.throwIfAborted();
        throw new MemoryEmbeddingError(timeout.aborted ? "timeout" : "invalid_response");
      }
      const entries = (data as { data?: unknown } | null)?.data;
      const embedding: unknown = Array.isArray(entries) && entries.length === 1 ? entries[0]?.embedding : undefined;
      if (!Array.isArray(embedding) || embedding.length !== dimension ||
          !embedding.every((value) => typeof value === "number" && Number.isFinite(value))) {
        throw new MemoryEmbeddingError("invalid_response");
      }
      const magnitude = Math.hypot(...embedding);
      if (!Number.isFinite(magnitude) || magnitude === 0) throw new MemoryEmbeddingError("invalid_response");
      return embedding;
    },
  };
}
