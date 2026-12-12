import { type BackgroundJobHandlers, type JobReceipt, type SemanticMemoryProvider, backgroundJobKey } from "@ownbot/adapter-kit";
import type { MemoryEmbedder } from "@ownbot/adapters";
import {
  type Db, forgetBotMemoryEmbedding, isCurrentBackgroundJob, loadBotMemoryEmbeddingSource,
  purgeBotMemoryEmbeddings, recallBotMemoryEmbeddings, retireBackgroundJob, storeBotMemoryEmbedding,
} from "@ownbot/db";

export function createSemanticMemoryProvider(db: Db, embedder: MemoryEmbedder, receipt?: JobReceipt): SemanticMemoryProvider {
  const provider: SemanticMemoryProvider = {
    async recall({ query, limit, signal, ...scope }) {
      const embedding = await embedder.embed(query, signal);
      signal.throwIfAborted();
      return recallBotMemoryEmbeddings(db, scope, { ...embedder, embedding, limit });
    },
    async save(scope) {
      const source = await loadBotMemoryEmbeddingSource(db, scope, embedder);
      if (!source) return provider.forget(scope);
      if (source.current) return;
      const embedding = await embedder.embed(source.text);
      await storeBotMemoryEmbedding(db, scope, { ...embedder, contentHash: source.contentHash, embedding, receipt });
    },
    forget: (scope) => forgetBotMemoryEmbedding(db, scope),
    purge: (scope) => purgeBotMemoryEmbeddings(db, scope),
  };
  return provider;
}

export function createMemorySyncHandler(db: Db, embedder?: MemoryEmbedder): BackgroundJobHandlers["memory.sync"] {
  return async (scope, receipt) => {
    const key = backgroundJobKey({ name: "memory.sync", payload: scope });
    if (receipt.userId !== scope.userId || receipt.key !== key || !await isCurrentBackgroundJob(db, receipt)) return;
    const provider = embedder && createSemanticMemoryProvider(db, embedder, receipt);
    if (scope.memoryId) {
      await provider?.save({ ...scope, memoryId: scope.memoryId });
    } else if (provider) {
      await provider.purge(scope);
    } else {
      // An archive can still need cleanup after the host disables embeddings.
      await purgeBotMemoryEmbeddings(db, scope);
    }
    await retireBackgroundJob(db, receipt);
  };
}
