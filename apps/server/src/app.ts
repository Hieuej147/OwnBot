import { DEV_USER_ID, getHostOwnerId } from "@ownbot/db";
import { personalProviderRoutes } from "./routes/personal-providers.ts";
import { createPersonalGatewaySignIn, createPersonalProviderExecutor, createPersonalProviders } from "./services/personal-providers.ts";
import { forwardUserComputerRoutes, internalUserComputerRoutes, userComputerRoutes } from "./routes/user-computers.ts";
import { createUserComputerService, type ComputerConnections } from "./services/user-computers.ts";
import { taskRoutes } from "./routes/tasks.ts";
import { createTaskService } from "./services/tasks.ts";
import { createArtifactService } from "./services/artifacts.ts";
import { createVoiceService } from "./services/voice.ts";
import { voiceRoutes, voiceSettingsRoutes } from "./routes/voice.ts";
import { artifactRoutes } from "./routes/artifacts.ts";
import { createBotThreadService, createThreadService } from "./services/threads.ts";
import { createAuditService } from "./services/audit.ts";
import { auditRoutes } from "./routes/audit.ts";
import { adminGovernanceRoutes } from "./routes/admin-governance.ts";
import { approvalRoutes } from "./routes/approvals.ts";
import { createApprovalService } from "./services/approvals.ts";
import { createBoundaryService } from "./services/boundaries.ts";
import { createBotService } from "./services/bots.ts";
import { createProviderSettings, providerNativeToolPreferences, ProviderSettingsError } from "./services/provider-settings.ts";
import { providerSettingsRoutes } from "./routes/provider-settings.ts";
import { createPolicyRuleService } from "./services/policy-rules.ts";
import { createSearchService } from "./services/search.ts";
import { createUsageService } from "./services/usage.ts";
import { createHealthService } from "./services/health.ts";
import { createNotificationService } from "./services/notifications.ts";
import { botNotificationRoutes, notificationRoutes, workerStatusRoutes } from "./routes/notifications.ts";
import { createMessagingService } from "./services/messaging.ts";
import { messagingIngressRoutes, messagingRoutes } from "./routes/messaging.ts";
import { Hono, type Context } from "hono";
import type { ArtifactStore, MessagingSurface, SecretStore } from "@ownbot/adapter-kit";
import { type ComposioSettings, type McpSettings, type MemoryEmbedder, PROVIDER_SESSIONS, createKubernetesProviderSignIn, createMessagingSurface, createComposioClient, createMemoryEmbedder, createSecretStore, parseAllowedOrigins } from "@ownbot/adapters";
import { createProviderRuntimes } from "@ownbot/runner/executor/cli-runtime.ts";
import { createTeachSessionRepo, getBotForUser, insertUsageRecord, type Db } from "@ownbot/db";
import { createHostOwnerCheck } from "@ownbot/runner/executor/host-owner.ts";
import { PROVIDER_NAMES, PersonalGatewayProviderSchema, ProviderIdSchema, WorkspaceProvidersSchema, type GatewaySignInStatusResult, type ModelGatewayProvider, type ModelGatewayMode, type ProviderModels } from "@ownbot/contracts";
import { getPersonalGatewaySelection, listSharedProviderUsage, listOwnerProviderUsage } from "@ownbot/db";
import { listModelGatewayCatalog, modelGatewayDeployment, modelGatewayEnabled } from "@ownbot/runner/executor/model-gateway.ts";
import { resolveProviderAccess } from "@ownbot/runner/executor/provider-access.ts";
import { type AppAuth, actorRoutes, createAppAuth, deviceKeysEnabled, publicAuthRoutes, requireUser, trustedOriginOnly } from "./auth/app-auth.ts";
import { parseAuthSettings } from "./auth/settings.ts";
import { deviceRoutes, hostMembershipRoutes, publicMobileSignInRoutes } from "./routes/host-membership.ts";
import { publicDesktopSessionRoutes } from "./routes/desktop-session.ts";
import { guardHostResources } from "./auth/host-resources.ts";
import { createHostMembershipService } from "./services/host-membership.ts";
import { createDesktopSessionService } from "./services/desktop-session.ts";
import { memberExitRoutes, peopleRoutes } from "./routes/people.ts";
import { createPeopleService } from "./services/people.ts";
import { type RemoteAgentSettings, env } from "@ownbot/runner/env.ts";
import type { EventPipelineConfig } from "@ownbot/runner/executor/event-pipeline.ts";
import type { AgentRuntime } from "@ownbot/runner/executor/agent-runtime.ts";
import { startRun, type RunExecutorDeps } from "@ownbot/runner/executor/run-executor.ts";
import { createProviderShortCall } from "@ownbot/runner/executor/provider-short-call.ts";
import { createUsageRecorder } from "@ownbot/runner/executor/usage-recorder.ts";
import { createActionGateway, createDbAuditStore, createDbPolicySource } from "@ownbot/runner/gateway/gateway.ts";
import { toolPolicyMode } from "@ownbot/runner/gateway/mode.ts";
import { createRemoteAgUiRuntime } from "@ownbot/runner/executor/remote-runtime.ts";
import { createRemoteCredentialLoader } from "@ownbot/runner/executor/remote-credential.ts";
import type { RuntimeFactory } from "@ownbot/runner/executor/runtime-registry.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { type ThreadTitleJob, createThreadTitler } from "@ownbot/runner/executor/thread-title.ts";
import { logRequestRefused, mapHttpError } from "./http/errors.ts";
import { clientIpMiddleware } from "./http/client-ip.ts";
import { apiRequestBodyLimit } from "./http/request-body-limit.ts";
import { createMemberRequestLimits, createRequestLimits } from "./http/request-limits.ts";
import { createLimitStore, type LimitStore } from "./services/limit-store.ts";
import { createComputerForwarder, type ComputerForwarding } from "./http/user-computer-forwarding.ts";
import { createRunStream } from "./http/stream-limits.ts";
import { requestCorrelation } from "./logging/context.ts";
import { createRunRequestService } from "./services/run-requests.ts";
import type { SubscribeRunEvents } from "@ownbot/runner/services/event-tail.ts";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import { sandboxLifecycle } from "@ownbot/runner/sandbox/from-env.ts";
import type { SandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { agentRoutes } from "./routes/agents.ts";
import { botRoutes } from "./routes/bots.ts";
import { botTemplateRoutes } from "./routes/bot-templates.ts";
import { createBotTemplateService } from "./services/bot-templates.ts";
import { botMemoryRoutes } from "./routes/bot-memories.ts";
import { botSkillRoutes, skillRoutes } from "./routes/skills.ts";
import { skillLearningSettingsRoutes, skillQuestionRoutes } from "./routes/skill-learning.ts";
import { createSkillLearningService } from "./services/skill-learning.ts";
import { createSkillService } from "./services/skills.ts";
import { createBotMemoryService } from "./services/bot-memories.ts";
import { healthRoutes } from "./routes/health.ts";
import { botConnectionRoutes, connectionCallbackPage, connectionRoutes, isConnectionCallback } from "./routes/connections.ts";
import { botMcpServerRoutes, mcpServerRoutes } from "./routes/mcp-servers.ts";
import { sandboxEgressRoutes } from "./routes/sandbox-egress.ts";
import { type SandboxEgressServiceDeps, createSandboxEgressService } from "./services/sandbox-egress.ts";
import { sandboxOwnerRoutes, sandboxScreenRoutes, sandboxTakeoverRoutes } from "./routes/sandbox-screen.ts";
import { createSandboxScreenService, sandboxScreenForDb, type SandboxScreenService } from "./services/sandbox-screen.ts";
import { createTeachTaskService, postTeachDraft, TeachTaskError } from "./services/teach-task.ts";
import { teachTaskRoutes } from "./routes/teach-task.ts";
import { policyRuleRoutes } from "./routes/policy-rules.ts";
import { runRoutes } from "./routes/runs.ts";
import { searchRoutes } from "./routes/search.ts";
import { secretRoutes } from "./routes/secrets.ts";
import { remoteAgentRoutes } from "./routes/remote-agents.ts";
import { createRemoteAgentTestService } from "./services/remote-agent-test.ts";
import { websiteLoginRoutes } from "./routes/website-logins.ts";
import { vaultRoutes } from "./routes/vault.ts";
import { createVaultService } from "./services/vault.ts";
import { createMcpMemberCredentialStore, type McpMemberCredentialStore } from "@ownbot/runner/services/mcp-member-credentials.ts";
import { createWebsiteLoginStore, type WebsiteLoginStore } from "@ownbot/runner/services/website-logins.ts";
import { botThreadRoutes, threadRoutes } from "./routes/threads.ts";
import { eventRoutes } from "./routes/events.ts";
import { createChangeFeed } from "./services/change-feed.ts";
import { channelRoutes } from "./routes/channels.ts";
import { createChannelService } from "@ownbot/runner/services/channels.ts";
import { usageRoutes } from "./routes/usage.ts";
import { scheduleRoutes } from "./routes/schedules.ts";
import { botHookDeliveryRoutes, botHookRoutes } from "./routes/routine-hooks.ts";
import { createScheduleService } from "@ownbot/runner/services/schedules.ts";
import { createBotHookService } from "./services/routine-hooks.ts";
import { createConnectionService } from "./services/connections.ts";
import { composioManagedConnector } from "./services/composio-connector.ts";
import { createMcpServerService } from "./services/mcp-servers.ts";
import { createDbSecretRecords, createSecretService } from "@ownbot/runner/services/secrets.ts";
import { type ToolRegistry, createMcpConnectionTest, createToolSources } from "@ownbot/runner/tools/governed.ts";

export interface AppDeps {
  db: Db;
  /** Defaults to durable admission. Only legacy characterization harnesses set false. */
  durable?: boolean;
  listen?: SubscribeRunEvents;
  runtime?: AgentRuntime;
  /** Event log batching; default from env (EVENT_*). */
  eventPipeline?: EventPipelineConfig;
  /** Titles a thread after a completed run; default createThreadTitler (THREAD_TITLES, THREAD_TITLE_MODEL). */
  titleThread?: (job: ThreadTitleJob) => Promise<void>;
  /** Where runs play; default a new registry. Passed in to stop or drain the runs from outside (SIGTERM, tests). */
  runs?: RunRegistry;
  /** Where bots' remote agent endpoints may be and how they are dialled; default env (REMOTE_AGENT_*). */
  remoteAgents?: RemoteAgentSettings;
  /** The runtime of agui_remote bots; default a RemoteAgUiRuntime on `remoteAgents`. */
  remoteRuntime?: RuntimeFactory;
  /** The tools of built-in bots; default the server's registry (tests pass their own). */
  toolRegistry?: ToolRegistry;
  memoryEmbedder?: MemoryEmbedder;
  /** Where MCP servers may be; default env (MCP_*). */
  mcp?: McpSettings;
  /** Composio; default env (COMPOSIO_*), which leaves it off. */
  composio?: ComposioSettings;
  /** Users' secrets; index.ts passes the store it checked at start. Default: one with no key, which refuses every value. */
  secrets?: SecretStore;
  websiteLogins?: WebsiteLoginStore;
  secretsKey?: string;
  mcpMemberCredentials?: McpMemberCredentialStore;
  onRunExecutorReady?: (deps: RunExecutorDeps & { runs: RunRegistry }) => void;
  messagingSurface?: MessagingSurface;
  /** The sandbox network ceiling and availability; default env (SANDBOX_EGRESS_ALLOWED_HOSTS, SANDBOX_PROVIDER). */
  sandboxEgress?: Omit<SandboxEgressServiceDeps, "db">;
  sandboxScreen?: SandboxScreenService;
  /** The sandbox lifecycle; default env (SANDBOX_PROVIDER). Tests pass one on the fake provider. */
  sandbox?: SandboxLifecycle;
  personalProviderExecutor?: ReturnType<typeof createPersonalProviderExecutor>;
  /** The models a member's owner grant offers; default the model gateway catalog. */
  ownerProviderCatalog?: (provider: ModelGatewayProvider, mode?: ModelGatewayMode) => Promise<ProviderModels | undefined>;
  artifactStore?: ArtifactStore;
  routineNow?: () => Date;
  computerSockets?: ComputerConnections;
  computerForwarding?: ComputerForwarding;
  desktopSessionNow?: () => Date;
  /** How requests are authenticated; default the sign-in configuration of the environment (refuses to start without one). */
  auth?: AppAuth;
  cliRuntime?: RuntimeFactory;
  readyTemplateProviders?: Parameters<typeof createBotTemplateService>[0]["readyProviders"];
  /** Runs, queued messages and channel writes one user may send per minute; default 30. Only isolated test stacks raise it. */
  sendRequestsPerMinute?: number;
  limitStore?: LimitStore;
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const durable = deps.durable ?? true;
  const mcp = deps.mcp ?? env.mcp;
  const secretsKey = deps.secretsKey ?? env.secretsKey;
  const secrets = deps.secrets ?? createSecretStore({ records: createDbSecretRecords(deps.db), encryptionKey: undefined });
  const mcpMemberCredentials = deps.mcpMemberCredentials ?? createMcpMemberCredentialStore(deps.db, secretsKey);
  const websiteLogins = deps.websiteLogins ?? createWebsiteLoginStore(deps.db, secretsKey);
  const schedules = createScheduleService(deps.db, { now: deps.routineNow });
  // The same sandbox tools as the workers offer (Always allow names them). The API never runs or reaps
  // computers; it only removes an idle one when its owner changes its network policy.
  const sandbox = deps.sandbox ?? sandboxLifecycle(deps.db, env.sandbox);
  const attachmentStorage = { sandbox, store: deps.artifactStore, maxBytes: env.artifacts.artifactMaxBytes, memberMaxBytes: env.artifacts.memberFileMaxBytes };
  const composio = deps.composio ?? env.composio;
  const composioClient = composio ? createComposioClient(composio) : undefined;
  const memoryEmbedder = deps.memoryEmbedder ?? (env.memoryEmbeddings ? createMemoryEmbedder(env.memoryEmbeddings) : undefined);
  const semanticMemoryEnabled = memoryEmbedder !== undefined;
  const toolSources = createToolSources({
    db: deps.db, secrets, mcp, schedules, sandbox, websiteLogins, secretsKey, loadMemberCredential: mcpMemberCredentials.load,
    attachments: attachmentStorage,
    memoryEmbedder,
    toolRegistry: deps.toolRegistry,
    composio: composio && composioClient ? { settings: composio, client: composioClient } : undefined,
  });
  const mcpServers = createMcpServerService({
    db: deps.db, settings: mcp, memberCredentials: mcpMemberCredentials,
    testConnection: createMcpConnectionTest({ db: deps.db, settings: mcp, secrets, loadMemberCredential: mcpMemberCredentials.load }),
  });

  app.use(requestCorrelation());
  app.use(clientIpMiddleware());
  app.route("/health", healthRoutes(createHealthService({ db: deps.db })));
  // Public ingress trusts only the bot integration's verified signature.
  const botHooks = createBotHookService({ db: deps.db, secrets, now: deps.routineNow });
  app.route("/api/bots/:botId/webhook", botHookDeliveryRoutes(botHooks, "webhook"));
  app.route("/api/bots/:botId/github", botHookDeliveryRoutes(botHooks, "github"));
  const messaging = createMessagingService({ db: deps.db, secrets, surface: deps.messagingSurface ?? createMessagingSurface(env.messaging), now: deps.routineNow });
  app.route("/api/messaging", messagingIngressRoutes(messaging));
  // Public sign-in and invitation acceptance come before membership enforcement.
  // Browser writes require a trusted origin; device credentials are authenticated first.
  const auth = deps.auth ?? createAppAuth(deps.db, parseAuthSettings(process.env, logEvent));
  const publicUrl = env.publicUrl ?? (auth.mode === "providers" ? auth.settings.baseUrl : undefined);
  const sendRequestsPerMinute = deps.sendRequestsPerMinute || undefined;
  const checkRequestBudget = createRequestLimits({ sendRequestsPerMinute });
  const limitStore = deps.limitStore ?? createLimitStore(deps.db);
  const checkMemberBudget = createMemberRequestLimits(limitStore, sendRequestsPerMinute);
  const hostMembership = createHostMembershipService(deps.db, sandbox, deps.computerSockets);
  const forwarding = deps.computerForwarding;
  const userComputers = createUserComputerService(deps.db, deps.computerSockets, forwarding && createComputerForwarder(forwarding));
  if (forwarding) app.route("/", forwardUserComputerRoutes(userComputers, forwarding.key));
  app.route("/", internalUserComputerRoutes(userComputers, secretsKey));
  const allowsDeviceKeys = deviceKeysEnabled(auth, publicUrl);
  const desktopSessions = createDesktopSessionService(deps.db, auth, allowsDeviceKeys, deps.desktopSessionNow);
  app.route("/api", publicAuthRoutes(auth, deps.db, checkRequestBudget));
  app.route("/api", publicDesktopSessionRoutes(desktopSessions, checkRequestBudget));
  app.route("/api/device-sign-in", publicMobileSignInRoutes(hostMembership, allowsDeviceKeys, checkRequestBudget));
  app.use("/api/me/providers/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  app.use("/api/*", requireUser(auth, deps.db, checkRequestBudget, publicUrl));
  app.use("/api/*", trustedOriginOnly(auth));
  const guard = guardHostResources(deps.db);
  app.use("/api/*", (c, next) => guard(c, async () => {
    await checkMemberBudget(c, c.get("actorId"));
    await apiRequestBodyLimit(c, next);
  }));
  app.route("/api", actorRoutes(deps.db));
  app.route("/api", userComputerRoutes(userComputers));
  app.route("/api/admin", hostMembershipRoutes(hostMembership));
  app.route("/api/me/devices", deviceRoutes(hostMembership, desktopSessions));
  const people = createPeopleService({ db: deps.db, sandbox,
    ...(env.sandbox.provider === "docker" ? { supervisor: { url: env.sandbox.supervisorUrl!, token: env.sandbox.supervisorToken! } } : {}),
  });
  const voice = createVoiceService({
    db: deps.db, encryptionKey: env.secretsKey,
    privateOrigins: parseAllowedOrigins(process.env.VOICE_PRIVATE_ORIGINS, "VOICE_PRIVATE_ORIGINS"),
  });
  app.route("/api/voice", voiceRoutes(voice));
  app.route("/api/admin/voice", voiceSettingsRoutes(voice));
  app.route("/api/admin", peopleRoutes(people));
  app.route("/api/me", memberExitRoutes(people));

  const remoteAgents = deps.remoteAgents ?? env.remoteAgents;
  const remoteCredential = createRemoteCredentialLoader(deps.db, secrets);
  app.get("/api/providers", async (c) => {
    const catalog = c.get("hostMember") ? (await hostMembership.memberProviders()).providers : ProviderIdSchema.options;
    const shared = c.get("hostMember") && modelGatewayEnabled() ? await listOwnerProviderUsage(deps.db, c.get("actorId"), c.get("hostOwnerId")) : [];
    const providers = [...new Set([...catalog, ...shared.map(({ provider }) => provider)])];
    return c.json({ providers: providers.map((id) => ({ id, name: PROVIDER_NAMES[id] })) });
  });
  const cliOwner = createHostOwnerCheck(deps.db, auth.mode === "single_user"
    ? { singleUser: true, ownerEmail: undefined }
    : { singleUser: false, ownerEmail: auth.settings.initialAdminEmails[0] });
  // On Kubernetes the API runs in-app CLI sign-in itself, behind the supervisor's provider routes.
  const kubernetesSignIn = env.sandbox.provider === "kubernetes" ? createKubernetesProviderSignIn(env.sandbox.kubernetes!) : undefined;
  const supervisor = kubernetesSignIn ? { url: "http://kubernetes-sign-in.invalid", token: "" }
    : env.sandbox.provider === "docker" ? { url: env.sandbox.supervisorUrl!, token: env.sandbox.supervisorToken! } : undefined;
  // Shared by every API replica; each use adds its own domain label before signing.
  const providerSigningKey = secretsKey ?? env.sandbox.supervisorToken ?? crypto.randomUUID();
  const providerSettings = createProviderSettings(supervisor ? {
    ...supervisor, ...(kubernetesSignIn ? { fetch: kubernetesSignIn.owner } : {}),
    account: { db: deps.db, ownerId: async () => (await getHostOwnerId(deps.db)) ?? (auth.mode === "single_user" ? DEV_USER_ID : undefined) },
  } : undefined);
  const personalProviders = createPersonalProviders({
    db: deps.db, signingKey: providerSigningKey,
    executor: deps.personalProviderExecutor ?? createPersonalProviderExecutor(supervisor
      ? { ...supervisor, ...(kubernetesSignIn ? { fetch: kubernetesSignIn.personal } : {}) } : undefined),
    ownerCatalog: deps.ownerProviderCatalog ?? ((provider, mode) =>
      provider === "claude" && mode !== "shared" ? providerSettings.models(provider) : listModelGatewayCatalog(provider, mode)),
  });
  const gatewaySignIn = createPersonalGatewaySignIn(undefined, providerSigningKey);
  async function gatewayStatusForActor(c: Context): Promise<GatewaySignInStatusResult> {
    const credentialId = c.get("authCredentialId") ?? (c.get("credential") === "single_user" ? "single_user" : undefined);
    return modelGatewayEnabled() && credentialId
      ? gatewaySignIn.status({ userId: c.get("actorId"), credentialId, checkCredential: c.get("checkCredential") }, c.req.raw.signal)
      : {};
  }
  app.get("/api/me/providers", async (c) => {
    const userId = c.get("actorId");
    const hostOwnerId = c.get("hostOwnerId");
    const hostAccess = await cliOwner(userId, { ...c.get("actor"), hostOwnerId });
    c.header("Cache-Control", "private, no-store");
    const available = hostAccess ? [] : await personalProviders.available();
    const usage = modelGatewayEnabled() && !hostAccess ? await listOwnerProviderUsage(deps.db, userId, hostOwnerId) : [];
    const sharedUsage = modelGatewayEnabled() && !hostAccess ? await listSharedProviderUsage(deps.db, userId, false, hostOwnerId) : [];
    const deployment = modelGatewayDeployment();
    const gatewayStatus = await gatewayStatusForActor(c);
    const providers = await Promise.all(ProviderIdSchema.options.map(async (id) => {
      const selected = deployment === undefined ? undefined : await getPersonalGatewaySelection(deps.db, { userId, provider: id }, deployment);
      const access = selected ? (selected.ready ? "own_sign_in" as const : "unavailable" as const)
        : await resolveProviderAccess({ db: deps.db, cliOwner: async () => hostAccess }, userId, id);
      const personal = available.includes(id) ? await personalProviders.status(userId, id)
        : access === "own_sign_in" && !selected ? "ready" as const : undefined;
      const ownerUsage = usage.find(({ provider }) => provider === id);
      const teamUsage = access === "shared" ? sharedUsage.find(({ provider }) => provider === id) : undefined;
      const gatewayProvider = PersonalGatewayProviderSchema.safeParse(id);
      const signIn = gatewayProvider.success
        ? gatewayStatus[gatewayProvider.data] ?? (selected
          ? { state: selected.ready ? "ready" as const : "needs_reconnect" as const, canConnect: false }
          : undefined)
        : undefined;
      return { id, name: PROVIDER_NAMES[id], access, ...(personal ? { personal } : {}),
        ...(signIn ? { gatewaySignIn: signIn } : {}),
        ...(kubernetesSignIn && !signIn && !kubernetesSignIn.supports(id) ? { signInUnavailableReason: "kubernetes_cli_signin_unavailable" } : {}),
        ...(ownerUsage ? { ownerUsage } : {}), ...(teamUsage ? { sharedUsage: teamUsage } : {}) };
    }));
    return c.json(WorkspaceProvidersSchema.parse({ providers }));
  });
  app.route("/api/me/providers", personalProviderRoutes(personalProviders, gatewaySignIn));
  app.route("/api/provider-settings", providerSettingsRoutes(providerSettings, providerNativeToolPreferences(deps.db), {
    status: gatewayStatusForActor, models: personalProviders.gatewayModels,
  }));
  const templates = createBotTemplateService({ db: deps.db, readyProviders: deps.readyTemplateProviders ?? (async () => {
    try {
      return (await providerSettings.list()).providers.filter(({ status }) => status === "ready").map(({ id }) => id);
    } catch (error) {
      if (error instanceof ProviderSettingsError) return [];
      throw error;
    }
  }) });
  app.route("/api/bot-templates", botTemplateRoutes(templates));
  const botService = createBotService({ db: deps.db, remoteAgentPrivateOrigins: remoteAgents.privateOrigins, semanticMemoryEnabled });
  app.route("/api/remote-agents", remoteAgentRoutes(createRemoteAgentTestService({ db: deps.db, secrets, bots: botService, settings: remoteAgents })));
  app.route("/api/bots", botRoutes(botService, templates));
  app.route("/api/bots/:botId/threads", botThreadRoutes(createBotThreadService(deps.db)));
  app.route("/api/channels", channelRoutes(createChannelService(deps.db)));
  app.route("/api/events", eventRoutes(createChangeFeed(deps.listen), limitStore));
  const artifacts = createArtifactService(deps.db, deps.artifactStore, env.artifacts.artifactMaxBytes, env.artifacts.memberFileMaxBytes);
  app.route("/api/artifacts", artifactRoutes(artifacts));
  app.route("/api/bots/:botId/policy-rules", policyRuleRoutes(createPolicyRuleService({ db: deps.db, registry: toolSources.toolRegistry, connectorTools: toolSources.connectorTools })));
  app.route("/api/bots/:botId/memories", botMemoryRoutes(createBotMemoryService({ db: deps.db, semanticMemoryEnabled })));
  const skills = createSkillService(deps.db);
  app.route("/api/skills", skillRoutes(skills));
  app.route("/api/bots/:botId/skills", botSkillRoutes(skills));
  const skillLearning = createSkillLearningService(deps.db);
  app.route("/api/admin/host/skill-learning", skillLearningSettingsRoutes(skillLearning));
  app.route("/api/threads", skillQuestionRoutes(skillLearning));
  app.route("/api/bots/:botId/mcp-servers", botMcpServerRoutes(mcpServers));
  const sandboxEgress = deps.sandboxEgress ?? { ceiling: env.sandbox.egressCeiling, available: env.sandbox.provider !== "none" };
  app.route("/api/bots/:botId/sandbox/egress", sandboxEgressRoutes(createSandboxEgressService({ db: deps.db, ...sandboxEgress, ...(sandbox ? { sandbox } : {}) })));
  const sandboxScreen = deps.sandboxScreen ?? createSandboxScreenService(sandboxScreenForDb(deps.db, undefined, env.artifacts.memberFileMaxBytes));
  app.route("/api/bots/:botId/sandbox/screen", sandboxScreenRoutes(sandboxScreen));
  app.route("/api/bots/:botId/sandbox", sandboxOwnerRoutes(sandboxScreen));
  app.route("/api/sandbox/takeovers", sandboxTakeoverRoutes(sandboxScreen));
  app.route("/api/bots/:botId/sandbox/website-logins", websiteLoginRoutes(websiteLogins));
  app.route("/api/mcp-servers", mcpServerRoutes(mcpServers));
  app.route("/api/schedules", scheduleRoutes(schedules));
  app.route("/api/routines", scheduleRoutes(schedules));
  app.route("/api/bots/:botId/integrations", botHookRoutes(botHooks));
  app.route("/api/bots/:botId/messaging", messagingRoutes(messaging));
  const notifications = createNotificationService(deps.db);
  app.route("/api/bots/:botId/notifications", botNotificationRoutes(notifications));
  app.route("/api/notifications", notificationRoutes(notifications));
  app.route("/api/worker-status", workerStatusRoutes(notifications));
  app.route("/api/secrets", secretRoutes(createSecretService(secrets)));
  app.route("/api/vault", vaultRoutes(createVaultService(deps.db, secretsKey), publicUrl));
  // One entry per managed connector that is on (rakazo integration providers); off: no route, no tool, no SDK.
  const connectors = { ...(composio && composioClient ? { composio: composioManagedConnector(composio, composioClient) } : {}) };
  const connections = createConnectionService({ db: deps.db, connectors });
  app.get("/api/config", (c) => c.json({ enabled: connections.enabled() }));
  if (connections.enabled()) {
    app.route("/api/connections", connectionRoutes(connections));
    app.route("/api/bots/:botId/connection-grants", botConnectionRoutes(connections));
  }
  app.route("/api/search", searchRoutes(createSearchService(deps.db)));
  app.route("/api/usage", usageRoutes(createUsageService(deps.db)));
  const audit = createAuditService(deps.db);
  const approvals = createApprovalService(deps.db);
  app.route("/api/audit", auditRoutes(audit));
  app.route("/api/admin", adminGovernanceRoutes({ boundaries: createBoundaryService(deps.db), approvals, audit }));
  const cli = {
    db: deps.db,
    cliSandbox: sandbox,
    cliOwner,
  };
  const shortCall = createProviderShortCall(cli, PROVIDER_SESSIONS);
  function createInProcessExecutor(): RunExecutorDeps & { runs: RunRegistry } {
    return {
      ...cli,
      attachmentStorage,
      runtime: deps.runtime,
      remoteAgents,
      remoteRuntime: deps.remoteRuntime ?? ((bot) => createRemoteAgUiRuntime({ bot, settings: remoteAgents, credential: remoteCredential })),
      cliRuntime: deps.cliRuntime ?? createProviderRuntimes(PROVIDER_SESSIONS),
      eventPipeline: deps.eventPipeline,
      titleThread: deps.titleThread ?? createThreadTitler({ db: deps.db, runtime: deps.runtime, shortCall }),
      ...toolSources,
      semanticMemoryEnabled,
      runs: deps.runs ?? new RunRegistry({ db: deps.db }),
    };
  }
  const executor = durable ? undefined : createInProcessExecutor();
  app.route("/api/tasks", taskRoutes(createTaskService(deps.db, executor
    ? (scope) => { executor.runs.stop({ ...scope, reason: "stop" }); }
    : undefined)));
  const runRequests = createRunRequestService(executor
    ? { mode: "in_process", db: deps.db, runs: executor.runs, start: (input) => startRun(executor, input) }
    : { mode: "durable", db: deps.db, listen: deps.listen });
  const skillAudit = createDbAuditStore(deps.db);
  async function teachingBot(scope: { userId: string; botId: string }) {
    const bot = await getBotForUser(deps.db, scope);
    return bot && !bot.archivedAt ? bot : null;
  }
  app.route("/api/bots/:botId/sandbox/teaching", teachTaskRoutes(createTeachTaskService({
    sessions: createTeachSessionRepo(deps.db),
    ownedBot: teachingBot,
    canUseProvider: async (userId) => Boolean(sandbox && await cli.cliOwner(userId)),
    teachingLease: sandboxScreen.teachingLease,
    capture: sandboxScreen.captureTeaching,
    protectedInput: sandboxScreen.protectedTeachInput,
    draft: (input) => shortCall({ ...input, recordLlmCall: createUsageRecorder({
      write: (record) => insertUsageRecord(deps.db, record),
      run: { userId: input.userId, botId: input.botId, threadId: input.threadId, runId: input.runId },
    }) }),
    audit: skillAudit,
    gateway: createActionGateway({ mode: toolPolicyMode(), audit: skillAudit, policies: createDbPolicySource(deps.db) }),
    install: ({ userId, botId }, slug, content, tx) => skills.installForBot(userId, botId, slug, content, tx),
    publish: postTeachDraft,
    test: async (scope, text) => {
      const bot = await teachingBot(scope);
      if (!bot) throw new TeachTaskError("not_found");
      return runRequests.startOnce(bot, scope.userId, text);
    },
  })));
  app.route("/api/threads", threadRoutes(createThreadService({ db: deps.db, runRequests, artifacts })));
  const runStream = createRunStream(limitStore);
  app.route("/api/threads", runRoutes(runRequests, runStream));
  app.route("/api/approvals", approvalRoutes({ approvals, runRequests }));
  deps.onRunExecutorReady?.(executor ?? createInProcessExecutor());
  app.route(
    "/api/agents",
    agentRoutes(runRequests, runStream),
  );

  app.onError((error, c) => {
    const mapped = mapHttpError(error);
    if (mapped) logRequestRefused(c, mapped);
    else logEvent({ event: "http.internal_error", error });
    // The browser opened this itself: it ends on the web page, the same for every refusal.
    if (isConnectionCallback(c.req.path)) return c.redirect(connectionCallbackPage("failed"), 302);
    if (mapped?.kind === "response") return mapped.response;
    if (mapped) return c.json(mapped.body, mapped.status);
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}
