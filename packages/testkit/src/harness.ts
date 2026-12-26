import { createEchoRuntime } from "./echo-runtime.ts";
import { createHash, createHmac } from "node:crypto";
import type { BaseEvent } from "@ag-ui/core";
import type { Hono } from "hono";
import {
  type DatabaseHandle,
  type Db,
  createDb,
  getSignInIdentity,
  insertPolicyRule,
  updateApprovalPreferences,
  sessions,
  setUserRole,
} from "@ownbot/db";
import { type AgentRuntime, type RunInput } from "@ownbot/runner/executor/agent-runtime.ts";
import { type AppDeps, createApp } from "@ownbot/server";
import { type EventPipelineConfig } from "@ownbot/runner/executor/event-pipeline.ts";
import { type EventSink, framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { type RemoteAgentSettings } from "@ownbot/runner/env.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import type { UserRole } from "@ownbot/contracts";
import { TEST_AUTH_SECRET, TEST_ORIGIN } from "./test-auth-env.ts";
import { seedDevUser } from "@ownbot/db/test-seed";

export interface AgentHarness {
  handle: DatabaseHandle;
  db: Db;
  app: Hono;
  /** Where the app's runs play: drain it before deleting what a run may still write to. */
  runs: RunRegistry;
  /** Drains the runs, then closes the pool: each harness holds up to `max` connections until closed. */
  close(): Promise<void>;
}

export function createAgentHarness(
  options: {
    runtime?: AgentRuntime;
    eventPipeline?: EventPipelineConfig;
    remoteAgents?: RemoteAgentSettings;
    remoteRuntime?: AppDeps["remoteRuntime"];
    titleThread?: AppDeps["titleThread"];
    toolRegistry?: AppDeps["toolRegistry"];
    memoryEmbedder?: AppDeps["memoryEmbedder"];
    mcp?: AppDeps["mcp"];
    composio?: AppDeps["composio"];
    sandboxEgress?: AppDeps["sandboxEgress"];
    sandboxScreen?: (db: Db) => NonNullable<AppDeps["sandboxScreen"]>;
    sandbox?: AppDeps["sandbox"];
    personalProviderExecutor?: AppDeps["personalProviderExecutor"];
    ownerProviderCatalog?: AppDeps["ownerProviderCatalog"];
    artifactStore?: AppDeps["artifactStore"];
    computerSockets?: AppDeps["computerSockets"];
    /** How the app authenticates; default the test sign-in configuration (test-auth-env.ts). */
    auth?: (db: Db) => NonNullable<AppDeps["auth"]>;
    /** Made from the harness's own database: a store, or what the test needs around it. */
    secrets?: (db: Db) => NonNullable<AppDeps["secrets"]>;
    websiteLogins?: (db: Db) => NonNullable<AppDeps["websiteLogins"]>;
    /**
     * A database of the test's own (a migrated scratch database), for a test that changes what the
     * whole deployment shares (Boundaries, team settings); the test closes and drops it.
     */
    database?: DatabaseHandle;
  } = {},
): AgentHarness {
  const handle = options.database ?? createDb();
  const runs = new RunRegistry({ db: handle.db });
  const app = createApp({ durable: false,
    db: handle.db,
    runtime: options.runtime ?? framesOf(createEchoRuntime()),
    eventPipeline: options.eventPipeline,
    runs,
    ...(options.remoteAgents ? { remoteAgents: options.remoteAgents } : {}),
    ...(options.remoteRuntime ? { remoteRuntime: options.remoteRuntime } : {}),
    ...(options.titleThread ? { titleThread: options.titleThread } : {}),
    ...(options.artifactStore ? { artifactStore: options.artifactStore } : {}),
    ...(options.computerSockets ? { computerSockets: options.computerSockets } : {}),
    ...(options.toolRegistry ? { toolRegistry: options.toolRegistry } : {}),
    ...(options.memoryEmbedder ? { memoryEmbedder: options.memoryEmbedder } : {}),
    ...(options.mcp ? { mcp: options.mcp } : {}),
    ...(options.composio ? { composio: options.composio } : {}),
    ...(options.sandboxEgress ? { sandboxEgress: options.sandboxEgress } : {}),
    ...(options.sandboxScreen ? { sandboxScreen: options.sandboxScreen(handle.db) } : {}),
    ...(options.sandbox ? { sandbox: options.sandbox } : {}),
    personalProviderExecutor: options.personalProviderExecutor,
    ...(options.ownerProviderCatalog ? { ownerProviderCatalog: options.ownerProviderCatalog } : {}),
    ...(options.auth ? { auth: options.auth(handle.db) } : {}),
    ...(options.secrets ? { secrets: options.secrets(handle.db) } : {}),
    ...(options.websiteLogins ? { websiteLogins: options.websiteLogins(handle.db) } : {}),
  });
  return {
    handle,
    db: handle.db,
    app,
    runs,
    async close() {
      await runs.drain();
      if (!options.database) await handle.close();
    },
  };
}

export type RuntimeScript = (input: RunInput, events: EventSink) => Promise<void>;

/**
 * A runtime whose next run plays the script given to `next`; one script per run. `next` throws
 * while the previous script is still unplayed: a run that never came, or one left over from an
 * earlier test, would otherwise take the wrong script.
 */
export function scriptedRuntime(): { runtime: AgentRuntime; next: (script: RuntimeScript) => void } {
  let current: RuntimeScript | null = null;
  return {
    runtime: framesOf({
      async run(input, events) {
        const script = current;
        current = null;
        if (!script) throw new Error("no script for this run");
        await script(input, events);
      },
    }),
    next: (script) => {
      if (current) throw new Error("the previous script was never played: no run took it");
      current = script;
    },
  };
}

export async function seedActor(db: Db, id: string = crypto.randomUUID()): Promise<string> {
  await seedDevUser(db, { id, email: `actor-${id}@example.com` });
  await signInAs(db, id);
  return id;
}

/**
 * Every tool runs unless a rule says otherwise (GOV1), so a test about the approval flow says
 * which tools ask, as the person would in Settings → Approvals: one personal ask rule per tool.
 */
export async function askBefore(db: Db, userId: string, tools: readonly string[]): Promise<void> {
  for (const tool of tools) await insertPolicyRule(db, { userId, effect: "ask", match: { tools: [tool] }, label: `test: ask before ${tool}` });
}

/**
 * Turns on the person's "Ask before making changes": every action that is not a read asks unless a
 * rule decides it, so an allow rule (Always allow) still runs without a question.
 */
export async function askBeforeChanges(db: Db, userId: string): Promise<void> {
  await updateApprovalPreferences(db, userId, { askBeforeChanges: true });
}

/** The session token of a test user's session: derived from the id, so asUser needs no lookup. */
function testSessionToken(userId: string): string {
  return createHash("sha256").update(`ownbot-test-session|${userId}`).digest("base64url");
}

/**
 * Gives the user a real better-auth session (a row in sessions, valid a day) and a role, so
 * asUser(userId) authenticates. seedActor does it; tests that create users another way call it.
 */
export async function signInAs(db: Db, userId: string, role: UserRole | null = "member"): Promise<void> {
  const token = testSessionToken(userId);
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const authEpoch = (await getSignInIdentity(db, userId))?.authEpoch ?? 0;
  await db.insert(sessions).values({ userId, token, expiresAt, authEpoch }).onConflictDoUpdate({ target: sessions.token, set: { expiresAt, authEpoch } });
  if (role) await setUserRole(db, userId, role);
}

/**
 * The headers that make a request this user's: the session cookie better-auth would have set
 * (token.HMAC-SHA256 signature, as better-call signs it) and the trusted origin a browser sends.
 * Every test authenticates through this one helper; the user needs signInAs first.
 */
export function asUser(userId: string): Record<string, string> {
  const token = testSessionToken(userId);
  const signature = createHmac("sha256", TEST_AUTH_SECRET).update(token).digest("base64");
  return { cookie: `ownbot.session_token=${encodeURIComponent(`${token}.${signature}`)}`, origin: TEST_ORIGIN };
}

export interface RunBodyInput {
  threadId: string;
  runId?: string;
  messages: unknown[];
  /** RunAgentInput.resume: answers to the thread's pending interrupts. */
  resume?: unknown[];
}

export function runBody(input: RunBodyInput): string {
  return JSON.stringify({
    threadId: input.threadId,
    runId: input.runId ?? crypto.randomUUID(),
    state: {},
    tools: [],
    context: [],
    forwardedProps: {},
    messages: input.messages,
    ...(input.resume !== undefined ? { resume: input.resume } : {}),
  });
}

/** Id of the actor's seed bot (its oldest, see seedBot), read through the API like a client would. */
export async function seededBotId(app: Hono, userId: string): Promise<string> {
  const response = await app.request("/api/bots", { headers: asUser(userId) });
  const { bots } = (await response.json()) as { bots: Array<{ id: string; createdAt: string }> };
  const bot = [...bots].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  if (!bot) throw new Error(`actor ${userId} has no bot`);
  return bot.id;
}

export interface PostRunInput {
  userId: string;
  /** Defaults to the actor's seed bot. */
  botId?: string;
  body: string;
}

export async function postRun(app: Hono, input: PostRunInput): Promise<Response> {
  const botId = input.botId ?? (await seededBotId(app, input.userId));
  return await app.request(`/api/agents/${botId}/runs`, {
    method: "POST",
    headers: { "content-type": "application/json", ...asUser(input.userId) },
    body: input.body,
  });
}

export async function getMessages(app: Hono, input: { userId: string; threadId: string }): Promise<Response> {
  return await app.request(`/api/threads/${input.threadId}/messages`, {
    headers: asUser(input.userId),
  });
}

/** The response's SSE events as they arrive; returning early cancels the body. */
export async function* sseEvents(response: Response): AsyncGenerator<BaseEvent> {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += value;
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const line = buffer.slice(0, end).split("\n").find((candidate) => candidate.startsWith("data:"));
        buffer = buffer.slice(end + 2);
        if (line) yield JSON.parse(line.slice("data:".length).trim()) as BaseEvent;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function readSseEvents(response: Response): Promise<BaseEvent[]> {
  const text = await response.text();
  const events: BaseEvent[] = [];
  for (const block of text.split("\n\n")) {
    const line = block.split("\n").find((candidate) => candidate.startsWith("data:"));
    if (!line) continue;
    events.push(JSON.parse(line.slice("data:".length).trim()) as BaseEvent);
  }
  return events;
}
