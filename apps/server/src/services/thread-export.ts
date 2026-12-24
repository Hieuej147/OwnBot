/** Thread transcripts as downloadable JSON or Markdown. Pure functions; the route is in threads.ts. */

import { stripVisualMarkers, type ExportFormat } from "@ownbot/contracts";

export interface Transcript {
  exportedAt: Date;
  bot: { id: string; name: string };
  thread: { id: string; title: string | null; createdAt: Date; archivedAt: Date | null };
  /** In display order. */
  messages: Array<{ id: string; role: string; text: string; createdAt: Date }>;
}

export function transcriptJson(transcript: Transcript): string {
  const { exportedAt, bot, thread, messages } = transcript;
  const body = {
    format: "ownbot.thread-export",
    version: 1,
    exportedAt,
    bot: { id: bot.id, name: bot.name },
    thread: {
      id: thread.id,
      title: thread.title,
      createdAt: thread.createdAt,
      archivedAt: thread.archivedAt,
    },
    messages: messages.map(({ id, role, text, createdAt }) => ({ id, role, text, createdAt })),
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}

const ROLE_LABELS: Record<string, string> = {
  user: "User",
  assistant: "Assistant",
  system: "System",
  tool: "Tool",
};

/**
 * Text that must stay literal on one Markdown line (titles, names): line breaks become spaces and
 * every ASCII punctuation character is backslash-escaped, which CommonMark allows for all of them,
 * so nothing in it can start a heading, list, link, emphasis, code span or HTML.
 */
function escapeInline(text: string): string {
  return text.replace(/\r\n|\r|\n/g, " ").replace(/[!-/:-@[-`{-~]/g, "\\$&");
}

/**
 * A fenced code block holding `text` verbatim. The fence is one backtick longer than the longest
 * backtick run in the text, so no line of the text can close it (CommonMark: a closing fence needs
 * at least as many backticks as the opening one).
 */
function fenced(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}\n${text}\n${fence}`;
}

/**
 * Message text goes in fenced code blocks: a message's own Markdown (an unclosed fence, a heading,
 * raw HTML) can then neither break the transcript's structure nor render as markup.
 */
export function transcriptMarkdown(transcript: Transcript): string {
  const { exportedAt, bot, thread, messages } = transcript;
  const lines = [
    `# ${escapeInline(thread.title ?? "Untitled chat")}`,
    "",
    `- Bot: ${escapeInline(bot.name)}`,
    `- Thread: ${thread.id}`,
    `- Created: ${thread.createdAt.toISOString()}`,
    ...(thread.archivedAt ? [`- Archived: ${thread.archivedAt.toISOString()}`] : []),
    `- Exported: ${exportedAt.toISOString()}`,
    `- Messages: ${messages.length}`,
  ];
  for (const message of messages) {
    const label = ROLE_LABELS[message.role] ?? escapeInline(message.role);
    lines.push("", `## ${label} · ${message.createdAt.toISOString()}`, "", fenced(message.role === "assistant" ? stripVisualMarkers(message.text) : message.text));
  }
  return `${lines.join("\n")}\n`;
}

/**
 * An ASCII-only download name from the title: diacritics dropped (Vietnamese đ → d), anything
 * else outside [a-z0-9] collapsed to "-"; the thread id prefix keeps names of same-titled chats apart.
 */
export function exportFilename(transcript: Transcript, format: ExportFormat): string {
  const slug = (transcript.thread.title ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 50)
    .replace(/^-+|-+$/g, "");
  return `${slug || "chat"}-${transcript.thread.id.slice(0, 8)}.${format}`;
}
