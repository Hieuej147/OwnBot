import { Link, Navigate, useLocation } from "react-router-dom";
import { IconMenu2 } from "@tabler/icons-react";
import type { ChatUrl } from "../../app/routes";
import { newChatPath } from "../../app/routes";
import { useAppFrame } from "../../app/use-app-frame";
import { useChatController } from "../../app/use-chat-controller";
import ChatPane from "../../components/chat/chat-pane";
import ChatSkeleton from "../../components/chat/chat-skeleton";
import ChatWorkspace from "../../components/chat/chat-workspace";
import FirstBotSetup from "../../components/bots/first-bot-setup";
import { Button } from "../../components/ui/button";
import { IconButton } from "../../components/ui/icon-button";
import { useMe } from "../../lib/auth/queries";
import type { PanelOpenRequest } from "../../lib/panel/side-panel-state";

/** `/`, `/b/<bot>`, `/c/new?bot=` and `/c/<thread>`: one chat in the app frame (a main chat opens its default thread). */
export default function ChatPage({ chat }: { chat: ChatUrl }) {
  const frame = useAppFrame();
  const location = useLocation();
  const c = useChatController(chat, frame);
  const me = useMe();
  const target = c.target;

  if (target.status === "redirect") return <Navigate to={target.to} replace state={location.state} />;
  // Show bot setup when the workspace has no bots.
  if (frame.bots?.length === 0 && chat.kind !== "thread") {
    return (
      <section aria-label="Bot setup" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {frame.openSidebar && (
          <header className="flex h-12 shrink-0 items-center border-b border-border px-3">
            <IconButton label="Open chats" icon={<IconMenu2 />} onClick={frame.openSidebar} />
          </header>
        )}
        <div className="mx-auto w-full max-w-2xl px-4 py-8">
          {me.data && <FirstBotSetup mode="first" member={me.data.role === "member"} privateWorkspace={me.data.role === "admin"} onCreate={frame.createBot} onInstallTemplate={frame.installBotTemplate} onConnectProvider={frame.openProviderSettings} />}
        </div>
      </section>
    );
  }
  if (target.status === "ready") {
    const state = location.state as { openPanel?: PanelOpenRequest } | null;
    const panelRequest = state?.openPanel && state.openPanel.botId === target.bot.id ? state.openPanel : null;
    return (
      <ChatWorkspace
        key={`${target.bot.id}:${target.session}`}
        botId={target.bot.id}
        draftKey={target.session}
        initialThreadId={target.threadId}
        onThreadIdChange={(id) => c.onThreadId(target.session, target.bot.id, id)}
      >
        <ChatPane
          bot={target.bot}
          threadId={target.threadId}
          now={frame.now}
          onOpenSidebar={frame.openSidebar}
          openComputerFromLink={c.computerOpen}
          panelRequest={panelRequest}
          onSaveBot={(patch) => frame.saveBot(target.bot.id, patch)}
          onAppearanceChange={(patch) => frame.changeBotAppearance(target.bot.id, patch)}
          onAccountSettings={c.openAccountSettings}
          motion={frame.motionFor(target.bot, frame.now)}
          chatMotion={(id) => frame.chatMotionFor(target.bot, id)}
          onRunActivity={frame.onRunActivity}
          onApprovalAnswered={frame.onApprovalAnswered}
          onRunCompleted={frame.onRunCompleted}
          onRunFinished={frame.invalidateChats}
        />
      </ChatWorkspace>
    );
  }
  return (
    <section aria-label="Chat" className="flex min-h-0 flex-1 flex-col">
      {frame.openSidebar && (
        <header className="flex h-12 shrink-0 items-center border-b border-border px-3">
          <IconButton label="Open chats" icon={<IconMenu2 />} onClick={frame.openSidebar} />
        </header>
      )}
      {target.status === "loading" ? (
        <div className="mx-auto w-full max-w-3xl px-4 py-6"><ChatSkeleton /></div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p role="alert" className="text-sm font-medium">{target.status === "missing" ? "This chat was not found." : "Could not open this chat."}</p>
          {target.status === "error"
            ? <Button variant="outline" size="sm" onClick={c.retryChat}>Try again</Button>
            : <Button variant="outline" size="sm" render={<Link to={newChatPath()} />}>Start a new chat</Button>}
        </div>
      )}
    </section>
  );
}
