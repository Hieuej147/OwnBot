import { useCallback, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import type { Bot } from "../api/bots";
import { ApiError } from "../api/client";
import { useChat, useDefaultThread } from "../lib/threads/queries";
import { useShellNavigation } from "./use-shell-navigation";
import { botSettingsRedirect, chatPath, computerPanelOpen, newChatPath, settingsPath, withComputerPanel, type AccountSection, type ChatUrl } from "./routes";
import type { AppFrame } from "./use-app-frame";
import { refreshChatList } from "../lib/threads/chat-list-sync";

/** What the main pane shows: the chat to open, or why there is none. */
type ChatTarget =
  | { status: "ready"; bot: Bot; threadId: string | undefined; session: string }
  | { status: "redirect"; to: string }
  | { status: "loading" }
  | { status: "missing" }
  | { status: "error" };

/** The bot used when a URL names none: the one with the most recent chat, else the first in the roster. */
function recentBot(bots: readonly Bot[]): Bot | undefined {
  return bots.reduce<Bot | undefined>((best, bot) => !best || (bot.lastActivityAt ?? "") > (best.lastActivityAt ?? "") ? bot : best, undefined);
}

/** The bot whose main chat a URL opens: the one it names, else the most recently active bot. */
export function mainChatBot(chat: ChatUrl, bots: readonly Bot[] | undefined): Bot | undefined {
  if (chat.kind !== "main" || !bots) return undefined;
  return chat.botId ? bots.find((candidate) => candidate.id === chat.botId) : recentBot(bots);
}

/** The bot and session a new chat had, kept when its URL becomes the stored thread's. */
interface Adopted { botId: string; session: string }

/**
 * Pick the chat for a URL. A new chat uses the bot it names, else the most recently active bot. A stored chat's
 * bot comes from the server (GET /api/threads/:id). `session` keys the chat workspace: it changes
 * only when another chat opens, not when a new chat gets its thread id.
 */
export function chatTarget(input: {
  chat: ChatUrl;
  locationKey: string;
  bots: readonly Bot[] | undefined;
  adopted: Adopted | undefined;
  lookup: { botId: string } | "loading" | "missing" | "error";
  /** The default thread of the main chat's bot (null: none yet), while the URL is a main chat. */
  main?: { threadId: string | null } | "loading" | "error";
}): ChatTarget {
  const { chat, bots } = input;
  if (!bots) return { status: "loading" };
  if (chat.kind === "main") {
    const bot = mainChatBot(chat, bots);
    if (!bot) return { status: "missing" };
    const main = input.main ?? "loading";
    if (main === "loading" || main === "error") return { status: main };
    return { status: "redirect", to: main.threadId ? chatPath(main.threadId) : newChatPath(bot.id) };
  }
  if (chat.kind === "new") {
    const bot = bots.find((candidate) => candidate.id === chat.botId) ?? recentBot(bots);
    return bot ? { status: "ready", bot, threadId: undefined, session: `new:${input.locationKey}` } : { status: "missing" };
  }
  if (input.lookup === "missing") return { status: "missing" };
  if (input.adopted) {
    const bot = bots.find((candidate) => candidate.id === input.adopted!.botId);
    return bot ? { status: "ready", bot, threadId: chat.threadId, session: input.adopted.session } : { status: "missing" };
  }
  if (input.lookup === "loading") return { status: "loading" };
  if (input.lookup === "error") return { status: "error" };
  // A chat of an archived bot is not listed and cannot be opened here.
  const bot = bots.find((candidate) => candidate.id === (input.lookup as { botId: string }).botId);
  return bot ? { status: "ready", bot, threadId: chat.threadId, session: `thread:${chat.threadId}` } : { status: "missing" };
}

export function useChatController(chat: ChatUrl, frame: AppFrame) {
  const queryClient = useQueryClient();
  const { location, navigate, writeThread } = useShellNavigation();
  const adopted = useRef(new Map<string, Adopted>());
  const threadId = chat.kind === "thread" ? chat.threadId : undefined;
  const adoptedEntry = threadId ? adopted.current.get(threadId) : undefined;
  const lookup = useChat(threadId, { fetch: !adoptedEntry });
  const main = useDefaultThread(mainChatBot(chat, frame.bots));
  const target = chatTarget({
    chat,
    locationKey: location.key,
    bots: frame.bots,
    adopted: adoptedEntry,
    lookup: lookup.data === null || (lookup.error instanceof ApiError && lookup.error.status === 404) ? "missing"
      : lookup.data ? { botId: lookup.data.botId } : lookup.isError ? "error" : "loading",
    main: main.data !== undefined ? { threadId: main.data } : main.isError ? "error" : "loading",
  });
  const session = target.status === "ready" ? target.session : null;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const botId = target.status === "ready" ? target.bot.id : null;

  const { setOpenBotId } = frame;
  useEffect(() => { setOpenBotId(botId); return () => setOpenBotId(null); }, [botId, setOpenBotId]);

  // An old `?bot-settings=` link on a chat opens that chat's bot settings page once the bot is known.
  const redirect = botId ? botSettingsRedirect(location.search, botId) : null;
  useEffect(() => { if (redirect) void navigate(redirect, { replace: true }); }, [redirect, navigate]);

  /** The open new chat was stored: its URL becomes the thread's without rebuilding the chat. */
  const onThreadId = useCallback((forSession: string, forBotId: string, id: string | undefined) => {
    if (!id || !forSession.startsWith("new:") || sessionRef.current !== forSession) return;
    adopted.current.set(id, { botId: forBotId, session: forSession });
    writeThread(id);
    void refreshChatList(queryClient);
    void queryClient.invalidateQueries({ queryKey: queryKeys.botChats(forBotId) });
  }, [queryClient, writeThread]);

  return {
    target: target.status === "redirect" && computerPanelOpen(location.search)
      ? { ...target, to: withComputerPanel(target.to) }
      : target,
    computerOpen: computerPanelOpen(location.search),
    onThreadId,
    retryChat: () => void (chat.kind === "main" ? main.refetch() : lookup.refetch()),
    openAccountSettings: (section: AccountSection) => void navigate(settingsPath(section)),
  };
}
