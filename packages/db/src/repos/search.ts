import { type SQL, and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "../client.ts";
import { botAccessCondition } from "./host-access.ts";
import { bots, messageSearchText, messageSearchVector, messages, notSetupMessage, threads } from "../schema.ts";
import { plainMarkdown, SEARCH_PAGE_DEFAULT } from "@ownbot/contracts";

export const SEARCH_RESULT_LIMIT = SEARCH_PAGE_DEFAULT;

// Private-use code points: ts_headline marks matches with these instead of HTML tags, and they
// are stripped from the message text first, so every marker in the output came from ts_headline.
const HIGHLIGHT_START = "\uE000";
const HIGHLIGHT_STOP = "\uE001";

const HEADLINE_OPTIONS = [
  `StartSel=${HIGHLIGHT_START}`,
  `StopSel=${HIGHLIGHT_STOP}`,
  "MaxWords=24",
  "MinWords=8",
  "MaxFragments=2",
  'FragmentDelimiter=" … "',
].join(", ");

export interface SnippetSegment {
  text: string;
  highlight: boolean;
}

export interface MessageSearchHit {
  threadId: string;
  botId: string;
  threadTitle: string | null;
  messageId: string;
  role: string;
  createdAt: Date;
  createdAtKey: string;
  snippet: SnippetSegment[];
}

/** Splits ts_headline output on the highlight markers into plain-text segments. */
export function parseHeadline(headline: string): SnippetSegment[] {
  const segments: SnippetSegment[] = [];
  let highlight = false;
  let text = "";
  const flush = () => {
    if (text === "") return;
    const last = segments.at(-1);
    if (last && last.highlight === highlight) last.text += text;
    else segments.push({ text, highlight });
    text = "";
  };
  for (const char of headline) {
    if (char === HIGHLIGHT_START || char === HIGHLIGHT_STOP) {
      flush();
      highlight = char === HIGHLIGHT_START;
    } else {
      text += char;
    }
  }
  flush();
  const cleaned: SnippetSegment[] = [];
  for (const segment of plainMarkdown(segments, true)) {
    const last = cleaned.at(-1);
    if (last?.highlight === segment.highlight) last.text += segment.text;
    else cleaned.push(segment);
  }
  return cleaned;
}

/**
 * `query` parsed by websearch_to_tsquery, which accepts any input without raising: quotes make a
 * phrase, `-word` excludes, `or` alternates, every other operator character is a separator. A
 * query without words matches nothing.
 */
function searchTsQuery(query: string): SQL {
  return sql`websearch_to_tsquery('simple'::regconfig, normalize(${query}::text, NFC))`;
}

/** True for messages matching `query`; the expression served by the GIN index messages_search_idx. */
export function messageMatches(query: string): SQL {
  return sql`${ne(messages.role, "reasoning")} and ${messageSearchVector(messages.content)} @@ ${searchTsQuery(query)}`;
}

interface MessageSearchInput {
  userId: string; query: string; botId?: string; limit?: number;
  after?: { createdAtKey: string; threadId: string; messageId: string };
}

/** The executable FTS query, also used for EXPLAIN against representative test data. */
export function messageSearchQuery(db: Db, input: MessageSearchInput) {
  const markers = HIGHLIGHT_START + HIGHLIGHT_STOP;
  const reply = alias(messages, "rich_ui_answer");
  const duplicateSummary = sql`${messages.content} ? 'surfaces' and coalesce(${messages.content}->>'text', '') = ''
    and exists (select 1 from ${messages} as ${reply} where ${reply.threadId} = ${threads.id}
      and ${reply.runId} = ${messages.runId} and ${reply.role} = 'assistant'
      and coalesce(trim(${reply.content}->>'text'), '') <> ''
      and ${messageSearchVector(reply.content)} @@ ${searchTsQuery(input.query)})`;
  return db
    .select({
      threadId: messages.threadId,
      botId: threads.botId,
      threadTitle: threads.title,
      messageId: messages.id,
      role: messages.role,
      createdAt: messages.createdAt,
      // Preserve all six fractional digits; JS Date is only for the display DTO.
      createdAtKey: sql<string>`to_char(${messages.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      headline: sql<string>`ts_headline('simple'::regconfig, translate(${messageSearchText(messages.content)}, ${markers}::text, ''), ${searchTsQuery(input.query)}, ${HEADLINE_OPTIONS}::text)`,
    })
    .from(messages)
    .innerJoin(threads, eq(messages.threadId, threads.id))
    .innerJoin(bots, eq(threads.botId, bots.id))
    .where(
      and(
        eq(threads.userId, input.userId),
        botAccessCondition(input.userId),
        isNull(threads.archivedAt),
        input.botId === undefined ? undefined : eq(threads.botId, input.botId),
        messageMatches(input.query),
        sql`not (${duplicateSummary})`,
        notSetupMessage(messages.content),
        input.after === undefined ? undefined : sql`(
          ${messages.createdAt} < ${input.after.createdAtKey}::timestamptz or
          (${messages.createdAt} = ${input.after.createdAtKey}::timestamptz and
           (${messages.threadId}, ${messages.id}) > (${input.after.threadId}::uuid, ${input.after.messageId}::text))
        )`,
      ),
    )
    .orderBy(desc(messages.createdAt), messages.threadId, messages.id)
    .limit(input.limit ?? SEARCH_RESULT_LIMIT);
}

/** Messages of the user's non-archived threads (any bot) matching `query`, newest first. */
export async function searchMessages(db: Db, input: MessageSearchInput): Promise<MessageSearchHit[]> {
  const rows = await messageSearchQuery(db, input);
  return rows.map(({ headline, ...row }) => ({ ...row, snippet: parseHeadline(headline) }));
}
