import type { UsageQuery } from "@ownbot/contracts";

export const queryKeys = {
  me: ["me"] as const,
  accountTimezone: ["account-timezone"] as const,
  authConfig: ["auth-config"] as const,
  people: ["admin", "people"] as const,
  hostInvitations: ["admin", "invitations"] as const,
  personAccess: (personId: string) => ["admin", "access", personId] as const,
  personSessions: (personId: string) => ["admin", "sessions", personId] as const,
  signInActivity: ["admin", "sign-in-activity"] as const,
  bots: ["bots"] as const,
  computerActivities: ["computer-activity"] as const,
  computerActivity: (botId: string) => ["computer-activity", botId] as const,
  workspaceFiles: (botId: string, path: string) => ["workspace-files", botId, path] as const,
  secrets: ["secrets"] as const,
  mcpServers: ["mcp-servers"] as const,
  botMcpGrants: (botId: string) => ["bots", botId, "mcp-grants"] as const,
  threadMessages: (threadId: string) => ["threads", threadId, "messages"] as const,
  threadSurface: (threadId: string, surfaceId: string) => ["threads", threadId, "surfaces", surfaceId] as const,
  earlierThreadMessages: (threadId: string, resetSeq: number, messageId?: string) => ["threads", threadId, "earlier-messages", resetSeq, messageId ?? null] as const,
  /** Every bot's chats, paged (the sidebar). Not under "threads": invalidating it must not reload a history. */
  chatList: ["chat-list"] as const,
  /** One chat's record, which says its bot. */
  chat: (threadId: string) => ["chat", threadId] as const,
  /** One bot's chats (its thread tabs and menu). Under the chat list, so a list refresh reloads it. */
  botChats: (botId: string) => ["chat-list", "bot", botId] as const,
  /** The thread a bot's main chat opens: a local bot's inbox, else its latest chat. */
  defaultThread: (botId: string) => ["default-thread", botId] as const,
  /** The group a bot's execution chat works for (null: the chat is not one). */
  executionThreadChannel: (threadId: string) => ["channel-execution-thread", threadId] as const,
  /** Group channels: the list, one channel, its history pages, its open tasks and one task. */
  channels: ["channels"] as const,
  channel: (channelId: string) => ["channels", channelId] as const,
  channelHistory: (channelId: string) => ["channels", channelId, "history"] as const,
  channelOpenTasks: (channelId: string) => ["channels", channelId, "open-tasks"] as const,
  channelMemories: (channelId: string) => ["channels", channelId, "memories"] as const,
  channelStoppedTasks: (channelId: string) => ["channels", channelId, "stopped-tasks"] as const,
  channelWaiting: (channelId: string) => ["channels", channelId, "waiting"] as const,
  channelTask: (channelId: string, taskId: string) => ["channels", channelId, "tasks", taskId] as const,
  /** Governance: Admin → Boundaries and Approvals, Settings → Approvals, what waits for the person, the Audit trail. */
  boundaries: ["admin", "boundaries"] as const,
  teamApprovals: ["admin", "approvals"] as const,
  approvals: ["approvals"] as const,
  approvalInbox: ["approvals", "inbox"] as const,
  routineCompletions: ["notifications", "proposed-completions"] as const,
  vaultRequests: ["vault", "requests"] as const,
  audit: (scope: "mine" | "everyone", filters: Record<string, string | undefined>) => ["audit", scope, filters] as const,
  usage: (p: UsageQuery) => ["usage", p.from, p.to, p.groupBy, ...(p.provider ? [p.provider] : [])] as const,
};
