import { z } from "zod";

export const SEARCH_QUERY_MAX_LENGTH = 200;
export const SearchQuerySchema = z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH)
  .refine((text) => !text.includes("\u0000"));

export const SEARCH_PAGE_DEFAULT = 20;
export const SEARCH_PAGE_MAX = 100;
export const SearchCursorSchema = z.string().min(1).max(8192).regex(/^[A-Za-z0-9_-]+$/);
/** Every parameter is singular. Limits outside 1–100 are rejected, never silently clamped. */
export const SearchRequestSchema = z.object({
  q: SearchQuerySchema.transform((text) => text.normalize("NFC")),
  botId: z.string().uuid().transform((id) => id.toLowerCase()).optional(),
  limit: z.string().regex(/^[0-9]+$/).default(String(SEARCH_PAGE_DEFAULT)).transform(Number)
    .pipe(z.number().int().min(1).max(SEARCH_PAGE_MAX)),
  cursor: SearchCursorSchema.optional(),
}).strict();
export type SearchRequest = z.infer<typeof SearchRequestSchema>;

export const SearchResultSchema = z.object({
  threadId: z.string(),
  botId: z.string(),
  threadTitle: z.string().nullable(),
  messageId: z.string(),
  role: z.string(),
  createdAt: z.string(),
  snippet: z.array(z.object({ text: z.string(), highlight: z.boolean() })),
});
export const SearchResponseSchema = z.object({
  results: z.array(SearchResultSchema).max(SEARCH_PAGE_MAX),
  nextCursor: SearchCursorSchema.nullable(),
});
export type SearchResult = z.infer<typeof SearchResultSchema>;
export type SearchResponse = z.infer<typeof SearchResponseSchema>;
