import { createHash } from "node:crypto";
import { z } from "zod";
import { SearchResponseSchema, type SearchRequest, type SearchResponse } from "@ownbot/contracts";
import { type Db, searchMessages } from "@ownbot/db";

export class SearchError extends Error {
  constructor() {
    super("invalid_query");
    this.name = "SearchError";
  }
}

const CursorPayload = z.object({
  v: z.literal(1),
  scope: z.string().regex(/^[a-f0-9]{64}$/),
  createdAtKey: z.string().datetime({ precision: 6 }).refine((key) => !key.startsWith("0000-")),
  threadId: z.string().uuid(),
  messageId: z.string().min(1).refine((id) => !id.includes("\u0000")),
}).strict();

function readCursor(cursor: string, scope: string) {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new SearchError();
  }
  const parsed = CursorPayload.safeParse(value);
  if (!parsed.success || parsed.data.scope !== scope) throw new SearchError();
  return parsed.data;
}

export type SearchService = ReturnType<typeof createSearchService>;

export function createSearchService(db: Db) {
  return {
    async search(userId: string, query: SearchRequest): Promise<SearchResponse> {
      // A cursor is an untrusted position, never an authorization capability. The query below
      // always enforces ownership and archive filters, including for a fabricated cursor.
      const scope = createHash("sha256").update(JSON.stringify([userId, query.botId ?? null, query.q])).digest("hex");
      const after = query.cursor === undefined ? undefined : readCursor(query.cursor, scope);
      const rows = await searchMessages(db, {
        userId, query: query.q, limit: query.limit + 1,
        ...(query.botId === undefined ? {} : { botId: query.botId }),
        ...(after === undefined ? {} : { after }),
      });
      const hits = rows.slice(0, query.limit);
      const last = hits.at(-1);
      const nextCursor = rows.length > query.limit && last ? Buffer.from(JSON.stringify({
        v: 1, scope, createdAtKey: last.createdAtKey, threadId: last.threadId, messageId: last.messageId,
      })).toString("base64url") : null;
      return SearchResponseSchema.parse({ results: hits.map((hit) => ({
        threadId: hit.threadId,
        botId: hit.botId,
        threadTitle: hit.threadTitle,
        messageId: hit.messageId,
        role: hit.role,
        createdAt: hit.createdAt.toISOString(),
        snippet: hit.snippet,
      })), nextCursor });
    },
  };
}
