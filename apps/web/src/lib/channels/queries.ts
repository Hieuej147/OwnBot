import { useContext, useEffect, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import { MCP_TOOL_PREFIX, type AnswerQuestionBody, type ChannelRecord, type ChannelTask, type ChannelTaskStatus, type ChannelWaitingItem, type UpdateChannelBody } from "@ownbot/contracts";
import {
  addChannelMember, cancelStoppedChannelTask, createChannel, getChannel, getChannelTask, listChannelMessages, listChannels, listOpenChannelTasks, readChannelThrough,
  addChannelMemory, deleteChannelMemory, getChannelWaiting, listChannelMemories, getExecutionThreadChannel, listStoppedChannelTasks, removeChannelMember, resetChannelContext, resumeChannelTask, sendChannelMessage, stopChannelTask, updateChannel,
} from "../../api/channels";
import { answerApproval } from "../../api/governance";
import { allowToolForBot } from "../../api/policy-rules";
import { historyMessages, isOpenTask, type SendAttempt } from "@ownbot/client-core";
import { isNotFound } from "./channel-errors";
import { ChangeFeedReady } from "../use-change-events";

/** How often an open task is read again while live changes are unavailable. */
export const TASK_POLL_MS = 3_000;
/** The safety read of an open task while live changes already announce each transition. */
export const TASK_FALLBACK_POLL_MS = 5 * 60_000;

/** How often an open task is read again: live channel changes carry its transitions when connected. */
export function channelTaskRefetchInterval(status: ChannelTaskStatus | undefined, liveChanges: boolean): number | false {
  if (!status || !isOpenTask(status)) return false;
  return liveChanges ? TASK_FALLBACK_POLL_MS : TASK_POLL_MS;
}

/** The open groups, or with `archived` the archived ones. */
export function useChannelList(archived = false, enabled = true) {
  return useInfiniteQuery({
    queryKey: archived ? [...queryKeys.channels, "archived"] : queryKeys.channels,
    enabled,
    queryFn: ({ pageParam }) => listChannels(pageParam, archived),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

/**
 * Creates a group, then adds its first bots one by one (the API adds members one at a time). The
 * group exists once created: a bot that cannot be added is reported, not undone.
 */
export function useCreateChannel() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ name, botIds }: { name: string; botIds: readonly string[] }) => {
      let channel = await createChannel(name);
      try {
        for (const botId of botIds) channel = await addChannelMember(channel.id, botId);
        return { channel, memberError: null };
      } catch (memberError) {
        return { channel, memberError };
      }
    },
    onSuccess: ({ channel, memberError }) => {
      if (memberError) void client.invalidateQueries({ queryKey: queryKeys.channel(channel.id), exact: true });
      else client.setQueryData(queryKeys.channel(channel.id), channel);
      void client.invalidateQueries({ queryKey: queryKeys.channels, exact: true });
    },
  });
}

/** One channel and its members; missing, foreign and malformed ids are all not found. */
export function useChannel(channelId: string) {
  return useQuery({
    queryKey: queryKeys.channel(channelId),
    queryFn: () => getChannel(channelId),
    retry: (count, error) => !isNotFound(error) && count < 1,
  });
}

export function useChannelMembers(channelId: string) {
  const client = useQueryClient();
  const settle = (channel?: ChannelRecord) => {
    if (channel) client.setQueryData(queryKeys.channel(channelId), channel);
    else void client.invalidateQueries({ queryKey: queryKeys.channel(channelId), exact: true });
    void client.invalidateQueries({ queryKey: queryKeys.channels, exact: true });
  };
  const add = useMutation({ mutationFn: (botId: string) => addChannelMember(channelId, botId), onSuccess: settle });
  const remove = useMutation({ mutationFn: (botId: string) => removeChannelMember(channelId, botId), onSuccess: () => settle() });
  return { add, remove };
}

/**
 * The shared history, newest page first; older pages load on demand from `olderCursor`. A refetch
 * reloads the loaded pages, so a new note or a bot's result appears with authors as the server wrote them.
 */
export function useChannelHistory(channelId: string) {
  const query = useInfiniteQuery({
    queryKey: queryKeys.channelHistory(channelId),
    queryFn: ({ pageParam }) => listChannelMessages(channelId, pageParam),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (page) => page.olderCursor ?? undefined,
  });
  return { ...query, messages: historyMessages(query.data?.pages) };
}

export function useReadOpenChannel(channelId: string, seq: number | undefined) {
  useEffect(() => {
    if (seq === undefined) return;
    const controller = new AbortController();
    let frame = 0;
    let read = false;
    const mark = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (read || document.visibilityState !== "visible" || !document.hasFocus()) return;
        read = true;
        void readChannelThrough(channelId, seq, controller.signal).catch(() => { read = false; });
      });
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    window.addEventListener("focus", mark);
    return () => {
      controller.abort();
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", mark);
      window.removeEventListener("focus", mark);
    };
  }, [channelId, seq]);
}

/**
 * The tasks this page follows: the channel's open tasks (read once when it opens, so a reload finds
 * them without their ids) and every task assigned here since. Each open one is read again until it
 * ends; polling stops when the page goes away. When a task ends, the history reloads for its result.
 */
export function useChannelTasks(channelId: string) {
  const client = useQueryClient();
  const liveChanges = useContext(ChangeFeedReady);
  const open = useQuery({ queryKey: queryKeys.channelOpenTasks(channelId), queryFn: () => listOpenChannelTasks(channelId), staleTime: Infinity, gcTime: 0 });
  const [assigned, setAssigned] = useState<ChannelTask[]>([]);
  const known = new Map<string, ChannelTask>();
  for (const task of [...(open.data?.tasks ?? []), ...assigned]) if (!known.has(task.id)) known.set(task.id, task);
  const results = useQueries({
    queries: [...known.values()].map((task) => ({
      queryKey: queryKeys.channelTask(channelId, task.id),
      queryFn: () => getChannelTask(channelId, task.id),
      initialData: task,
      // Read now, then on the interval while open: initial data is what the page saw last, maybe long ago.
      initialDataUpdatedAt: 0,
      refetchInterval: (query: { state: { data?: ChannelTask } }) => channelTaskRefetchInterval(query.state.data?.status, liveChanges),
      refetchIntervalInBackground: false,
    })),
  });
  const tasks = results.map((result) => result.data!).sort((left, right) => left.request.seq - right.request.seq);

  const ended = useRef(new Set<string>());
  // By task and update: a task continued after it stopped ends again, and its new answer is read too.
  const endedNow = tasks.filter((task) => !isOpenTask(task.status) && !ended.current.has(`${task.id}@${task.updatedAt}`)).map((task) => `${task.id}@${task.updatedAt}`).join();
  useEffect(() => {
    if (!endedNow) return;
    for (const id of endedNow.split(",")) ended.current.add(id);
    void client.invalidateQueries({ queryKey: queryKeys.channelHistory(channelId) });
  }, [endedNow, channelId, client]);

  return {
    tasks,
    openError: open.error,
    retryOpen: () => void open.refetch(),
    follow: (task: ChannelTask) => setAssigned((current) => current.some((known) => known.id === task.id) ? current : [...current, task]),
  };
}

/** The one composer's send: the server routes the message; the page follows every task it started. */
export function useChannelSend(channelId: string, follow: (task: ChannelTask) => void) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (attempt: SendAttempt) => sendChannelMessage(channelId, attempt),
    onSuccess: (result) => { for (const task of result.tasks) follow(task); return client.invalidateQueries({ queryKey: queryKeys.channelHistory(channelId) }); },
  });
}

/** Changes to the group (name, instructions, lead, archive); the list and the page read it again. */
export function useUpdateChannel(channelId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateChannelBody) => updateChannel(channelId, body),
    onSuccess: (channel) => {
      client.setQueryData(queryKeys.channel(channelId), channel);
      void client.invalidateQueries({ queryKey: queryKeys.channels });
      void client.invalidateQueries({ queryKey: queryKeys.channelHistory(channelId) });
    },
  });
}

/** Resets what the members read here; the history shows the divider. */
export function useResetChannelContext(channelId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => resetChannelContext(channelId),
    onSuccess: () => { void client.invalidateQueries({ queryKey: queryKeys.channelHistory(channelId) }); },
  });
}

/** Stops a task and the work under it; the page reads the task and the history again. */
export function useStopTask(channelId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (taskId: string) => stopChannelTask(channelId, taskId),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.channel(channelId) }),
  });
}

/**
 * The work that stopped and waits for the person. The change stream
 * reads it again; Continue and Reassign hand the task back to the page to follow, Cancel drops it.
 */
export function useStoppedTasks(channelId: string, follow: (task: ChannelTask) => void) {
  const client = useQueryClient();
  const list = useQuery({ queryKey: queryKeys.channelStoppedTasks(channelId), queryFn: () => listStoppedChannelTasks(channelId) });
  const reread = () => client.invalidateQueries({ queryKey: queryKeys.channel(channelId) });
  const resume = useMutation({
    mutationFn: ({ taskId, recipientBotId }: { taskId: string; recipientBotId: string | null }) => resumeChannelTask(channelId, taskId, recipientBotId),
    onSuccess: (task) => { client.setQueryData(queryKeys.channelTask(channelId, task.id), task); follow(task); },
    onSettled: reread,
  });
  const cancel = useMutation({ mutationFn: (taskId: string) => cancelStoppedChannelTask(channelId, taskId), onSettled: reread });
  return { tasks: list.data?.tasks ?? [], resume, cancel };
}

/**
 * Fetch group approvals and questions while a followed task needs a person. Refresh the
 * list after each answer or channel change.
 */
export function useChannelWaiting(channelId: string, waitingTaskIds: string) {
  const client = useQueryClient();
  const list = useQuery({
    queryKey: [...queryKeys.channelWaiting(channelId), waitingTaskIds],
    queryFn: () => getChannelWaiting(channelId),
    enabled: waitingTaskIds !== "",
  });
  const answer = useMutation({
    mutationFn: async (input: { item: ChannelWaitingItem } & ({ approved: boolean; always?: string } | { questionAnswer: AnswerQuestionBody })) => {
      const { item } = input;
      if ("questionAnswer" in input) return answerApproval(item.interruptId, input.questionAnswer);
      const { approved, always } = input;
      // Always allow saves the rule first (fetch_url and MCP tools name the call it is for), then approves this call.
      if (always) await allowToolForBot(item.botId, always, always === "fetch_url" || always.startsWith(MCP_TOOL_PREFIX) ? item.interruptId : undefined);
      await answerApproval(item.interruptId, item.live && item.kind === "hand_off" ? { doneByPerson: approved } : { approved });
    },
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.channel(channelId) }),
  });
  return { items: waitingTaskIds === "" ? [] : list.data ?? [], answer };
}

/** The group's memories for its settings, with add and delete; a live change reloads them. */
export function useChannelMemories(channelId: string) {
  const client = useQueryClient();
  const list = useQuery({ queryKey: queryKeys.channelMemories(channelId), queryFn: () => listChannelMemories(channelId) });
  const settle = () => client.invalidateQueries({ queryKey: queryKeys.channelMemories(channelId) });
  const add = useMutation({ mutationFn: (text: string) => addChannelMemory(channelId, text), onSuccess: settle });
  const remove = useMutation({ mutationFn: (memoryId: string) => deleteChannelMemory(channelId, memoryId), onSuccess: settle });
  return { list, add, remove };
}

/** The group a chat works for when it is a bot's execution chat of a group; null for any other chat. */
export function useExecutionThreadChannel(threadId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.executionThreadChannel(threadId ?? ""),
    queryFn: () => getExecutionThreadChannel(threadId!),
    enabled: threadId !== undefined,
    staleTime: Infinity,
    retry: false,
  });
}
