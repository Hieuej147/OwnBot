import { channelProblem, type SendAttempt } from "@ownbot/client-core";
import { ChannelHistorySchema, ChannelMemoryListSchema, ChannelMemorySchema, ChannelMessageSchema, ChannelPageSchema,
  ChannelReadPositionSchema, ChannelRecordSchema, ChannelTaskListSchema, ChannelTaskSchema, ReadThroughBodySchema,
  SendChannelMessageResultSchema, UnreadChannelCountSchema, type ChannelRecord, type UpdateChannelBody } from "@ownbot/contracts";
import type { HostRequest } from "../api/host";
import { hostEmpty, hostJson, HostResponseError, jsonInit } from "../api/json";

const root = "/api/channels";
const path = (id: string) => `${root}/${encodeURIComponent(id)}`;
const member = (id: string, botId: string) => `${path(id)}/members/${encodeURIComponent(botId)}`;
const task = (id: string, taskId: string) => `${path(id)}/tasks/${encodeURIComponent(taskId)}`;

export async function listGroups(request: HostRequest, archived: boolean, signal: AbortSignal) {
  return (await hostJson(request, `${root}?limit=100${archived ? "&archived=true" : ""}`, ChannelPageSchema, { signal })).channels;
}
export function readGroup(request: HostRequest, id: string, signal: AbortSignal) {
  return hostJson(request, path(id), ChannelRecordSchema, { signal });
}

export function readGroupMessage(request: HostRequest, id: string, messageId: string, signal: AbortSignal) {
  return hostJson(request, `${path(id)}/messages/${encodeURIComponent(messageId)}`, ChannelMessageSchema, { signal });
}

export function readGroupPosition(request: HostRequest, id: string, signal: AbortSignal) {
  return hostJson(request, `${path(id)}/read-state`, ChannelReadPositionSchema, { signal });
}

export function updateGroupReadState(request: HostRequest, id: string, seq: number, signal: AbortSignal) {
  return hostJson(request, `${path(id)}/read-state`, ChannelReadPositionSchema,
    jsonInit("POST", ReadThroughBodySchema.parse({ action: "read", seq }), signal));
}

export async function countUnreadGroups(request: HostRequest, signal: AbortSignal) {
  try {
    return (await hostJson(request, `${root}/unread-count`, UnreadChannelCountSchema, { signal })).unread;
  } catch (error) {
    if (error instanceof HostResponseError && error.status === 404) return 0;
    throw error;
  }
}

/** Members are added one at a time. The group exists once created, so a bot that cannot join is reported and not undone. */
export async function createGroup(request: HostRequest, name: string, botIds: readonly string[]): Promise<{ group: ChannelRecord; memberError?: unknown }> {
  let group = await hostJson(request, root, ChannelRecordSchema, jsonInit("POST", { name }));
  try {
    for (const botId of botIds) group = await addMember(request, group.id, botId);
    return { group };
  } catch (memberError) { return { group, memberError }; }
}
export function updateGroup(request: HostRequest, id: string, body: UpdateChannelBody) {
  return hostJson(request, path(id), ChannelRecordSchema, jsonInit("PATCH", body));
}
export function addMember(request: HostRequest, id: string, botId: string) {
  return hostJson(request, member(id, botId), ChannelRecordSchema, { method: "PUT" });
}
export function removeMember(request: HostRequest, id: string, botId: string) {
  return hostEmpty(request, member(id, botId), { method: "DELETE" });
}
/** Members then read only what comes after. The person still sees the whole history. */
export function resetGroup(request: HostRequest, id: string) {
  return hostEmpty(request, `${path(id)}/reset`, { method: "POST" });
}

/** One page, oldest first. */
export function readGroupHistory(request: HostRequest, id: string, before: number | undefined, signal: AbortSignal) {
  return hostJson(request, `${path(id)}/messages${before === undefined ? "" : `?before=${before}`}`, ChannelHistorySchema, { signal });
}
/** The host reads from the text which bots to ask. Sending the same attempt again returns the first result. */
export function sendToGroup(request: HostRequest, id: string, attempt: SendAttempt) {
  return hostJson(request, `${path(id)}/send`, SendChannelMessageResultSchema, jsonInit("POST", attempt));
}
export async function listGroupTasks(request: HostRequest, id: string, state: "open" | "stopped", signal: AbortSignal) {
  return (await hostJson(request, `${path(id)}/tasks?state=${state}`, ChannelTaskListSchema, { signal })).tasks;
}
export function stopTask(request: HostRequest, id: string, taskId: string) {
  return hostJson(request, `${task(id, taskId)}/stop`, ChannelTaskSchema, { method: "POST" });
}
/** Continues stopped work with its own bot (null) or gives it to another member. */
export function resumeTask(request: HostRequest, id: string, taskId: string, recipientBotId: string | null) {
  return hostJson(request, `${task(id, taskId)}/resume`, ChannelTaskSchema, jsonInit("POST", { recipientBotId }));
}
export function dropTask(request: HostRequest, id: string, taskId: string) {
  return hostJson(request, `${task(id, taskId)}/cancel`, ChannelTaskSchema, { method: "POST" });
}

export async function listGroupMemories(request: HostRequest, id: string, signal: AbortSignal) {
  return (await hostJson(request, `${path(id)}/memories`, ChannelMemoryListSchema, { signal })).memories;
}
export function addGroupMemory(request: HostRequest, id: string, text: string) {
  return hostJson(request, `${path(id)}/memories`, ChannelMemorySchema, jsonInit("POST", { text }));
}
export function deleteGroupMemory(request: HostRequest, id: string, memoryId: string) {
  return hostEmpty(request, `${path(id)}/memories/${encodeURIComponent(memoryId)}`, { method: "DELETE" });
}

export function groupFailure(error: unknown) {
  return error instanceof HostResponseError ? channelProblem(error.status, error.code) : "Could not reach OwnBot. Check your connection and try again.";
}
