import { useCallback, useEffect, useRef, useState } from "react";
import { useOutletContext } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import type { InstallBotTemplate } from "@ownbot/contracts";
import { createBot, listBots, updateBot, updateBotAppearance } from "../api/bots";
import { getMe } from "../lib/auth/queries";
import type { Bot, BotPatch, NewBotInput } from "../lib/bots/types";
import { installBotTemplate } from "../lib/bots/templates";
import type { AppearancePatch } from "../lib/avatar/avatar";
import type { AvatarMotionId } from "../lib/avatar/avatar-motion";
import { botsWithNewMessages } from "../lib/bots/bot-activity";
import { useRecentBotActivity } from "../lib/bots/recent-activity";
import { useBotMotion } from "../lib/bots/use-bot-motion";
import { useFeedQueryOptions } from "../lib/feed-query";
import type { RunActivity } from "../lib/chat/use-run-activity";
import { useNow } from "../hooks/use-now";
import { useSidebarDrawer } from "../hooks/use-sidebar-drawer";
import { useShellNavigation } from "./use-shell-navigation";
import { adminPath, botChatPath, chatPath, groupPath, paths, settingsPath } from "./routes";
import { refreshChatList } from "../lib/threads/chat-list-sync";

/** What every page inside the app frame (chat, bots) shares with it. */
export interface AppFrame {
  /** Non-archived bots in roster order; undefined while loading. */
  bots: Bot[] | undefined;
  now: number;
  motionFor: (bot: Pick<Bot, "id" | "lastActivityAt" | "pendingApprovals" | "activity">, now: number) => AvatarMotionId;
  /** The motion of one chat of a bot: its own run, or Idle. */
  chatMotionFor: (bot: Pick<Bot, "id" | "activity">, threadId: string) => AvatarMotionId;
  onRunActivity: (botId: string, activity: RunActivity | null) => void;
  onApprovalAnswered: (botId: string) => void;
  onRunCompleted: (botId: string, threadId: string | undefined) => void;
  /** Opens the chat list; given on mobile, where the list is a drawer. */
  openSidebar: (() => void) | undefined;
  /** The bot whose chat is open, so its avatar does not wiggle for its own messages. */
  setOpenBotId: (botId: string | null) => void;
  /** A run ended or a chat changed: the chat list and the bots' latest messages are refetched. */
  invalidateChats: () => void;
  saveBot: (botId: string, patch: BotPatch) => Promise<void>;
  changeBotAppearance: (botId: string, patch: AppearancePatch) => Promise<void>;
  openNewBot: () => void;
  /** Creates a bot and opens its chat (the first-bot page and the New bot form). */
  createBot: (input: NewBotInput) => Promise<void>;
  installBotTemplate: (input: InstallBotTemplate) => Promise<void>;
  /** Settings → Providers, where a provider is connected. */
  openProviderSettings: () => void;
}

/** The frame's state: the bot list, the sidebar, avatars in motion and the New bot dialog. */
export function useAppFrameController() {
  const queryClient = useQueryClient();
  const bots = useQuery({
    queryKey: queryKeys.bots,
    queryFn: listBots,
    ...useFeedQueryOptions(),
  });
  const me = useQuery({ queryKey: queryKeys.me, queryFn: getMe, staleTime: Infinity });
  const { isMobile, drawerOpen, setDrawerOpen } = useSidebarDrawer();
  const { navigate, state: url } = useShellNavigation();
  const [newBotOpen, setNewBotOpen] = useState(false);
  const roster = useRecentBotActivity(bots.data, bots.dataUpdatedAt);
  const { onRunActivity, onApprovalAnswered, onRunCompleted, onBotCreated, wiggle, motionFor, chatMotionFor } = useBotMotion(roster);
  const now = useNow();
  const openBotIdRef = useRef<string | null>(null);
  const [openBotId, setOpenBotIdState] = useState<string | null>(null);
  const setOpenBotId = useCallback((botId: string | null) => { openBotIdRef.current = botId; setOpenBotIdState(botId); }, []);

  // Compare each refreshed bot list with its predecessor to find messages that arrived elsewhere.
  const botsRef = useRef<Bot[] | null>(null);
  useEffect(() => {
    if (!bots.data) return;
    const before = botsRef.current;
    if (before) wiggle(botsWithNewMessages(before, bots.data, openBotIdRef.current ?? ""));
    botsRef.current = bots.data;
  }, [bots.data, wiggle]);

  const invalidateChats = useCallback(() => {
    void refreshChatList(queryClient);
    const botId = openBotIdRef.current;
    if (botId) void queryClient.invalidateQueries({ queryKey: queryKeys.botChats(botId) }, { cancelRefetch: false });
    void queryClient.invalidateQueries({ queryKey: queryKeys.bots });
  }, [queryClient]);

  function openCreatedBot(created: Awaited<ReturnType<typeof createBot>>) {
    queryClient.setQueryData<Bot[]>(queryKeys.bots, (current) => [
      ...(current ?? []),
      { ...created, lastActivityAt: null, lastMessagePreview: null, pendingApprovals: 0, unreadChats: 0, activity: { running: null, lastFailure: null, chats: [] } },
    ]);
    void queryClient.invalidateQueries({ queryKey: queryKeys.bots });
    onBotCreated(created.id);
    setNewBotOpen(false);
    void navigate(botChatPath(created.id));
  }

  async function saveBot(botId: string, patch: BotPatch): Promise<void> {
    const updated = await updateBot(botId, patch);
    queryClient.setQueryData<Bot[]>(queryKeys.bots, (current) =>
      (current ?? []).map((bot) => (bot.id === updated.id ? { ...bot, ...updated } : bot)),
    );
    void queryClient.invalidateQueries({ queryKey: queryKeys.bots });
  }

  /**
   * Shows the new look (colour, avatar, or both) at once and saves it in one request. When saving
   * fails, each field goes back to its old value unless something else changed it meanwhile, and
   * the studio is told.
   */
  async function changeBotAppearance(botId: string, patch: AppearancePatch): Promise<void> {
    const previous = bots.data?.find((bot) => bot.id === botId);
    if (!previous) return;
    // A poll that started before this change would answer with the old look and overwrite the paint.
    await queryClient.cancelQueries({ queryKey: queryKeys.bots });
    const update = (change: (bot: Bot) => Bot) =>
      queryClient.setQueryData<Bot[]>(queryKeys.bots, (current) =>
        (current ?? []).map((bot) => (bot.id === botId ? change(bot) : bot)),
      );
    update((bot) => ({ ...bot, ...patch }));
    try {
      await updateBotAppearance(botId, patch);
      void queryClient.invalidateQueries({ queryKey: queryKeys.bots });
    } catch (cause) {
      update((bot) => ({
        ...bot,
        ...(patch.color !== undefined && bot.color === patch.color ? { color: previous.color } : {}),
        ...(patch.avatar !== undefined && JSON.stringify(bot.avatar) === JSON.stringify(patch.avatar)
          ? { avatar: previous.avatar }
          : {}),
      }));
      throw cause;
    }
  }

  const go = (to: string) => { setDrawerOpen(false); void navigate(to); };

  const frame: AppFrame = {
    bots: roster, now, motionFor, chatMotionFor, onRunActivity, onApprovalAnswered, onRunCompleted,
    openSidebar: isMobile ? () => setDrawerOpen(true) : undefined,
    setOpenBotId, invalidateChats, saveBot, changeBotAppearance,
    openNewBot: () => { setDrawerOpen(false); setNewBotOpen(true); },
    createBot: async (input) => openCreatedBot(await createBot(input)),
    installBotTemplate: async (input) => openCreatedBot(await installBotTemplate(input)),
    openProviderSettings: () => { setNewBotOpen(false); go(settingsPath("providers")); },
  };
  return {
    frame, botList: { ...bots, data: roster }, me: me.data, isMobile, drawerOpen, setDrawerOpen, newBotOpen, setNewBotOpen,
    isChat: Boolean(url.chat),
    activeBotId: url.chat ? openBotId : null, activeChannelId: url.groups?.kind === "group" ? url.groups.channelId : undefined,
    pages: {
      home: paths.root,
      bots: paths.bots,
      groups: paths.groups,
      openGroup: (id: string) => go(groupPath(id)),
      openChat: (id: string, messageId?: string) => go(chatPath(id, messageId)),
      admin: () => go(adminPath("people")),
      settings: () => go(settingsPath()),
    },
  };
}

/** The frame a page inside the app layout renders in. */
export function useAppFrame(): AppFrame {
  return useOutletContext<AppFrame>();
}
