import {
  ChannelHistorySchema, ChannelMemoryListSchema, ChannelMemorySchema, ChannelPageSchema, ChannelWaitingSchema, ExecutionThreadChannelSchema, ChannelRecordSchema, ChannelTaskListSchema, ChannelTaskSchema,
  ChannelReadPositionSchema, ReadThroughBodySchema, type SendChannelMessageBody, SendChannelMessageResultSchema, type UpdateChannelBody,
} from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

const base = "/api/channels";
const channel = (channelId: string) => `${base}/${encodeURIComponent(channelId)}`;
const json = (method: string, body?: object): RequestInit => ({
  method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
});

/** The person's open groups (or archived ones), most recently changed first. */
export async function listChannels(cursor?: string, archived = false) {
  const params = new URLSearchParams();
  if (cursor) params.set("cursor", cursor);
  if (archived) params.set("archived", "true");
  const query = params.toString();
  return ChannelPageSchema.parse(await apiJson<unknown>(`${base}${query ? `?${query}` : ""}`));
}
export async function createChannel(name: string) { return ChannelRecordSchema.parse(await apiJson<unknown>(base, json("POST", { name }))); }
export async function getChannel(channelId: string) { return ChannelRecordSchema.parse(await apiJson<unknown>(channel(channelId))); }
export async function readChannelThrough(channelId: string, seq: number, signal: AbortSignal) {
  const body = ReadThroughBodySchema.parse({ action: "read", seq });
  return ChannelReadPositionSchema.parse(await apiJson<unknown>(`${channel(channelId)}/read-state`, { ...json("POST", body), signal }));
}
export async function addChannelMember(channelId: string, botId: string) {
  return ChannelRecordSchema.parse(await apiJson<unknown>(`${channel(channelId)}/members/${encodeURIComponent(botId)}`, json("PUT")));
}
export async function removeChannelMember(channelId: string, botId: string) {
  await apiNoContent(`${channel(channelId)}/members/${encodeURIComponent(botId)}`, json("DELETE"));
}
/** The group's memories, oldest first. */
export async function listChannelMemories(channelId: string) {
  return ChannelMemoryListSchema.parse(await apiJson<unknown>(`${channel(channelId)}/memories`));
}
export async function addChannelMemory(channelId: string, text: string) {
  return ChannelMemorySchema.parse(await apiJson<unknown>(`${channel(channelId)}/memories`, json("POST", { text })));
}
export async function deleteChannelMemory(channelId: string, memoryId: string) {
  await apiNoContent(`${channel(channelId)}/memories/${encodeURIComponent(memoryId)}`, json("DELETE"));
}
/** Members read only what comes after; the person still sees the whole history, with a divider. */
export async function resetChannelContext(channelId: string) {
  await apiNoContent(`${channel(channelId)}/reset`, json("POST"));
}
/** One page of history, oldest first; `before` is the previous page's `olderCursor`. */
export async function listChannelMessages(channelId: string, before?: number) {
  return ChannelHistorySchema.parse(await apiJson<unknown>(`${channel(channelId)}/messages${before === undefined ? "" : `?before=${before}`}`));
}
export async function getChannelTask(channelId: string, taskId: string) {
  return ChannelTaskSchema.parse(await apiJson<unknown>(`${channel(channelId)}/tasks/${encodeURIComponent(taskId)}`));
}
/** Tasks still queued or admitted, so a reopened channel follows them again. */
export async function listOpenChannelTasks(channelId: string) {
  return ChannelTaskListSchema.parse(await apiJson<unknown>(`${channel(channelId)}/tasks?state=open`));
}
/** The approvals and hand-offs the group's running work waits for (answered through Approvals). */
export async function getChannelWaiting(channelId: string) {
  return ChannelWaitingSchema.parse(await apiJson<unknown>(`${channel(channelId)}/waiting`)).items;
}
/** Work that stopped and waits for Continue, Reassign or Cancel (none in an archived group). */
export async function listStoppedChannelTasks(channelId: string) {
  return ChannelTaskListSchema.parse(await apiJson<unknown>(`${channel(channelId)}/tasks?state=stopped`));
}
/** Continue stopped work with its bot (null), or reassign it to another member. */
export async function resumeChannelTask(channelId: string, taskId: string, recipientBotId: string | null) {
  return ChannelTaskSchema.parse(await apiJson<unknown>(`${channel(channelId)}/tasks/${encodeURIComponent(taskId)}/resume`, json("POST", { recipientBotId })));
}
/** Drops stopped work: it keeps how it ended and leaves the stopped work. */
export async function cancelStoppedChannelTask(channelId: string, taskId: string) {
  return ChannelTaskSchema.parse(await apiJson<unknown>(`${channel(channelId)}/tasks/${encodeURIComponent(taskId)}/cancel`, json("POST")));
}
/** A message from the one composer; the server routes it. A retry with the same operation id returns the first result. */
export async function sendChannelMessage(channelId: string, body: SendChannelMessageBody) {
  return SendChannelMessageResultSchema.parse(await apiJson<unknown>(`${channel(channelId)}/send`, json("POST", body)));
}
/** Name, instructions, lead, archive. */
export async function updateChannel(channelId: string, body: UpdateChannelBody) {
  return ChannelRecordSchema.parse(await apiJson<unknown>(channel(channelId), json("PATCH", body)));
}
/** Stops a task and the work under it. */
export async function stopChannelTask(channelId: string, taskId: string) {
  return ChannelTaskSchema.parse(await apiJson<unknown>(`${channel(channelId)}/tasks/${encodeURIComponent(taskId)}/stop`, json("POST")));
}
/** The group a thread works for, when it is a channel execution thread (404 otherwise). */
export async function getExecutionThreadChannel(threadId: string) {
  return ExecutionThreadChannelSchema.parse(await apiJson<unknown>(`${base}/execution-threads/${encodeURIComponent(threadId)}`));
}
