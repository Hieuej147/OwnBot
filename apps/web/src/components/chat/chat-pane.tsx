import { canClearChatContext } from "@ownbot/client-core";
import { useCallback, useEffect, useRef, useState } from "react";
import { isHostManager } from "@ownbot/contracts";
import { useAuiState } from "@assistant-ui/react";
import { IconDots, IconLayoutSidebarRight, IconMail, IconMenu2, IconSettings } from "@tabler/icons-react";
import { Link } from "react-router-dom";
import { type AccountSection, type BotSection, groupPath, settingsPath } from "../../app/routes";
import type { AppearancePatch } from "../../lib/avatar/avatar";
import type { AvatarMotionId } from "../../lib/avatar/avatar-motion";
import { useMe } from "../../lib/auth/queries";
import type { Bot, BotPatch } from "../../lib/bots/types";
import { useExecutionThreadChannel } from "../../lib/channels/queries";
import { useRunActivity, type RunActivity } from "../../lib/chat/use-run-activity";
import { useOnRunFinished } from "../../lib/chat/use-run-finished";
import { useApprovalInboxQuery } from "../../lib/governance/queries";
import { type PanelOpenRequest, availablePanelFaces, useSidePanelState } from "../../lib/panel/side-panel-state";
import { useComputerPrewarm } from "../../lib/panel/computer-prewarm";
import { useChatHistory, useDefaultThread } from "../../lib/threads/queries";
import { useMarkChatUnread } from "../../lib/threads/read-state";
import { DraftGuard } from "../account/draft-guard";
import { Avatar } from "../bots/bot-avatar";
import ExportMenu from "../export/export-menu";
import { RightPanel } from "../panel/right-panel";
import { IconButton } from "../ui/icon-button";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import Chat from "./chat";
import ChatTabs from "./chat-tabs";
import ClearContextButton from "./clear-context-button";
import { OpenFileTabContext } from "./file-tabs-context";
import VoiceCall from "./voice-call";
import { useVoiceStatus } from "../../lib/voice/queries";

function ChatReadMenu({ id }: { id: string }) {
  const history = useChatHistory(id);
  const unread = useMarkChatUnread(id);
  if (!history.data?.readPosition) return null;
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="Chat options" className="shrink-0" />}><IconDots /></DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem disabled={unread.isPending} onClick={() => unread.mutate()}><IconMail />Mark as unread</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    {unread.isError && <p role="alert" className="sr-only">Could not mark the chat unread.</p>}
  </>;
}

interface ChatPaneProps {
  bot: Bot;
  /** The open chat; undefined for a new chat that has no thread yet. */
  threadId: string | undefined;
  now: number;
  /** Opens the chat list; given on mobile, where the list is a drawer. */
  onOpenSidebar?: (() => void) | undefined;
  openComputerFromLink: boolean;
  panelRequest?: PanelOpenRequest | null;
  onSaveBot: (patch: BotPatch) => Promise<void>;
  onAppearanceChange: (patch: AppearancePatch) => Promise<void>;
  onAccountSettings: (section: AccountSection) => void;
  /** The motion of the bot's avatar (derived from this chat's run and the bot's activity). */
  motion: AvatarMotionId;
  /** The motion of one of the bot's chats, for the list of its other chats. */
  chatMotion: (threadId: string) => AvatarMotionId;
  /** What the open chat's run is doing; the avatars show it. */
  onRunActivity: (botId: string, activity: RunActivity | null) => void;
  /** The open chat answered the approval it waited for. */
  onApprovalAnswered: (botId: string) => void;
  /** A run of the open chat completed. */
  onRunCompleted: (botId: string, threadId: string | undefined) => void;
  /** A run ended, so the chat list and the bot's latest message may have changed. */
  onRunFinished: () => void;
}

/** The open chat under a header with its bot, Export and the right panel, and the bot's chat tabs. */
export default function ChatPane({
  bot,
  threadId,
  now,
  onOpenSidebar,
  openComputerFromLink,
  panelRequest,
  onSaveBot,
  onAppearanceChange,
  onAccountSettings,
  motion,
  chatMotion,
  onRunActivity,
  onApprovalAnswered,
  onRunCompleted,
  onRunFinished,
}: ChatPaneProps) {
  const chatTitle = useAuiState((state) => state.threadListItem.title);
  const threadKey = useAuiState((state) => state.threadListItem.id);
  const voice = useVoiceStatus();
  const me = useMe();
  const manager = isHostManager(me.data?.role);
  const workspaceAccess = manager || bot.workspaceOwned === true;
  const channel = useExecutionThreadChannel(threadId);
  const group = channel.data;
  const mainThread = useDefaultThread(bot);
  const isMainChat = threadId !== undefined && mainThread.data === threadId;
  const remote = bot.runtime.kind === "agui_remote";
  useComputerPrewarm(bot.id);
  const availableFaces = workspaceAccess ? availablePanelFaces({ threadId, groupChat: channel.isSuccess ? !!group : undefined, remote }) : [];

  const visiblePanelRequest = !workspaceAccess || (remote && (panelRequest?.face === "computer" || panelRequest?.face === "files")) ? null : panelRequest;
  const panel = useSidePanelState(me.data?.id, bot.id, workspaceAccess && openComputerFromLink && !remote, visiblePanelRequest);
  const hasFileTabs = panel.tabs.some((tab) => typeof tab !== "string");
  const panelOpen = panel.open && (workspaceAccess || hasFileTabs);
  const [settingsState, setSettingsState] = useState<{ botId: string; section: BotSection | null; routine?: string | undefined }>({
    botId: bot.id,
    section: panelRequest?.botId === bot.id ? (panelRequest.section ?? null) : null,
    routine: panelRequest?.botId === bot.id ? panelRequest.routine : undefined,
  });
  const handledRequestRef = useRef<string | null>(panelRequest?.nonce ?? null);

  if (settingsState.botId !== bot.id) {
    setSettingsState({
      botId: bot.id,
      section: panelRequest?.botId === bot.id ? (panelRequest.section ?? null) : null,
      routine: panelRequest?.botId === bot.id ? panelRequest.routine : undefined,
    });
    handledRequestRef.current = panelRequest?.botId === bot.id ? panelRequest.nonce : null;
  }

  useEffect(() => {
    if (!panelRequest || panelRequest.botId !== bot.id || handledRequestRef.current === panelRequest.nonce) return;
    handledRequestRef.current = panelRequest.nonce;
    setSettingsState({
      botId: bot.id,
      section: panelRequest.section ?? null,
      routine: panelRequest.routine,
    });
  }, [bot.id, panelRequest]);

  useOnRunFinished(onRunFinished);
  const completed = useCallback(() => onRunCompleted(bot.id, threadId), [bot.id, threadId, onRunCompleted]);
  const answered = useCallback(() => onApprovalAnswered(bot.id), [bot.id, onApprovalAnswered]);
  const { data: approvals } = useApprovalInboxQuery();
  const liveApproval = approvals?.some((item) => item.live && item.threadId === threadId) ?? false;
  const { run, failure, waitingApproval } = useRunActivity(threadId, completed, answered, liveApproval);
  useEffect(() => {
    onRunActivity(bot.id, { threadId, run, failure, waitingApproval });
    return () => onRunActivity(bot.id, null);
  }, [bot.id, threadId, run, failure, waitingApproval, onRunActivity]);

  const empty = useAuiState(({ thread }) => thread.isEmpty && !thread.isLoading);
  return (
    <DraftGuard blockNavigation={workspaceAccess && panelOpen}>
      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <section aria-label="Chat" className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex h-12 shrink-0 items-center gap-2 px-3 md:px-4">
            {onOpenSidebar && <IconButton label="Open chats" icon={<IconMenu2 />} onClick={onOpenSidebar} />}
            {/* One bot, one motion: the header holds a still frame while this chat's status line or
                error notice plays it. */}
            <Avatar bot={bot} size="sm" className="size-7" motion={motion}
              still={empty || !!run || !!failure || motion === "done"} />
            <div className="min-w-0 grow">
              <h1 className="truncate text-sm font-medium">{bot.name}</h1>
              <p className="truncate text-xs text-muted-foreground">{chatTitle ?? "New chat"}</p>
            </div>
            {manager && voice.data?.enabled === false && <Link to={settingsPath("voice")} className="shrink-0 text-xs text-muted-foreground underline">Set up voice</Link>}
            {/* ClearContextButton below is keyed by the same ID; sibling keys must differ. */}
            <VoiceCall key={"voice-" + threadKey} bot={bot} enabled={voice.data?.enabled === true} />
            <ExportMenu />
            {threadId && isMainChat && <ClearContextButton
              key={threadId} threadId={threadId} disabled={!canClearChatContext(isMainChat, !!run || waitingApproval)}
            />}
            {threadId && <ChatReadMenu key={`read-${threadId}`} id={threadId} />}
            {(workspaceAccess || hasFileTabs) && (
              <IconButton
                label={panelOpen ? "Close panel" : "Open panel"}
                icon={<IconLayoutSidebarRight />}
                aria-expanded={panelOpen}
                onClick={panel.toggleOpen}
              />
            )}
            {workspaceAccess && (
              <IconButton
                label="Bot settings"
                icon={<IconSettings />}
                onClick={() => {
                  setSettingsState((prev) => ({ ...prev, section: null }));
                  panel.openFace("settings");
                }}
              />
            )}
          </header>
          <ChatTabs bot={bot} activeThreadId={threadId} activeTitle={group?.channelName ? `# ${group.channelName}` : chatTitle} now={now} chatMotion={chatMotion} />
          {group ? (
            <div role="note" className="flex items-center gap-2 border-b border-border bg-muted/50 px-4 py-1.5 text-xs">
              <span className="flex-1">This chat is {bot.name}'s work for the group <span className="font-medium">{group.channelName}</span>. Answers are posted there.</span>
              <Link to={groupPath(group.channelId)} className="font-medium underline">Open group</Link>
            </div>
          ) : null}
          <OpenFileTabContext.Provider value={panel.openFile}>
            <Chat bot={bot} motion={motion} threadId={threadId} waitingApproval={waitingApproval} groupChat={!!group} />
          </OpenFileTabContext.Provider>
        </section>
        <RightPanel
          member={me.data?.role === "member"}
          bot={bot}
          motion={motion}
          availableFaces={availableFaces}
          open={panelOpen}
          tabs={panel.tabs}
          active={panel.active}
          expanded={panel.expanded}
          onToggleExpanded={panel.toggleExpanded}
          onSelectTab={panel.selectTab}
          onOpenFace={panel.openFace}
          onCloseTab={(id) => panel.closeTab(id, availableFaces)}
          onClosePanel={panel.closePanel}
          settingsSection={settingsState.section}
          onSettingsSection={(section) => setSettingsState((prev) => ({ ...prev, section }))}
          initialRoutine={settingsState.routine}
          onSaveBot={onSaveBot}
          onAppearanceChange={onAppearanceChange}
          onAccountSettings={onAccountSettings}
        />
      </div>
    </DraftGuard>
  );
}
