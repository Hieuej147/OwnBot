import { z } from "zod";

export const ProviderIdSchema = z.enum([
  "claude", "codex", "opencode", "antigravity", "cursor", "cline", "kimi", "devin",
  "copilot", "mistral", "hermes", "grok", "acp", "pi", "inception", "deepseek", "openrouter", "muse",
]);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

/** Whether the adapter can report USD cost. ACP reporting depends on the agent. */
export function providerReportsCost(provider: ProviderId): boolean {
  switch (provider) {
    // Claude Code reports total_cost_usd. These Pi profiles all read usage.cost.total.
    case "claude": case "pi": case "inception": case "deepseek": case "openrouter":
    // The ACP adapters accept optional USD cost in session usage updates.
    case "acp": case "opencode": case "antigravity": case "cursor": case "cline":
    case "kimi": case "devin": case "copilot": case "mistral": case "hermes": case "grok":
      return true;
    default:
      return false;
  }
}

export const CLAUDE_SUBSCRIPTION_COST_NOTE = "Claude subscription cost is an estimate based on API prices.";
export const ProviderNativeToolModeSchema = z.enum(["ownbot_only", "native_on"]);
export type ProviderNativeToolMode = z.infer<typeof ProviderNativeToolModeSchema>;

/** Members get the provider's own tools until the owner turns them off; their computer is a sandbox. */
export const DEFAULT_PROVIDER_NATIVE_TOOL_MODE: ProviderNativeToolMode = "native_on";

// Pins with an isolated native-off configuration that retains the OwnBot bridge.
export function supportsOwnBotOnly(provider: ProviderId): boolean {
  return provider === "claude" || provider === "codex" || provider === "pi" ||
    provider === "inception" || provider === "deepseek" || provider === "openrouter";
}

export const NATIVE_TOOL_APPROVAL_NOTICE = "Applies to members who use a personal sign-in, a Team key, or your shared account. Your own runs keep the provider's tools. When on, the provider's own command and file tools replace OwnBot's and run in the member's computer sandbox. Except with Claude, those calls skip approvals and Boundaries and may not appear in the OwnBot audit. Claude checks each native call with OwnBot.";
export const OWNBOT_ONLY_UNAVAILABLE_NOTICE = "This provider cannot currently run in OwnBot-only mode.";

// Custom ACP uses a separate connection and has no managed sign-in or provider home.
export const PERSONAL_SIGN_IN_PROVIDERS: readonly ProviderId[] = ProviderIdSchema.options.filter((id) => id !== "acp");

export interface SharedProviderAccess {
  /** The key the owner saves for Team use in Settings, Providers. */
  key: string;
  terms: string;
}

/**
 * Whether members can use a provider through the host. A shared provider runs only on the API key the
 * owner saved for Team use. The model gateway keeps that key outside the member's computer.
 */
export const SHARED_PROVIDER_ACCESS: Readonly<Record<ProviderId, SharedProviderAccess | null>> = {
  claude: { key: "Anthropic API key", terms: "Anthropic’s API terms apply to shared Claude Code usage." },
  codex: { key: "OpenAI API key", terms: "OpenAI’s API terms apply to shared Codex usage." },
  opencode: { key: "OpenCode Go API key", terms: "OpenCode Go’s terms apply to shared usage." },
  pi: { key: "named model provider API key", terms: "The selected model provider’s API terms apply to shared Pi usage." },
  inception: { key: "Inception API key", terms: "Inception’s API terms apply to shared usage." },
  deepseek: { key: "DeepSeek API key", terms: "DeepSeek’s API terms apply to shared usage." },
  openrouter: { key: "OpenRouter API key", terms: "OpenRouter’s API terms apply to shared usage." },
  antigravity: { key: "Gemini API key", terms: "Google’s Gemini API terms apply to shared Antigravity usage." },
  copilot: { key: "OpenAI API key", terms: "GitHub Copilot and OpenAI API terms apply to shared Copilot BYOK usage." },
  cursor: null, cline: null, kimi: null, devin: null,
  mistral: null, hermes: null, grok: null, acp: null,
  muse: null,
};

/** Providers with Team API-key support. */
export const SHARED_CLI_PROVIDERS: readonly ProviderId[] = ProviderIdSchema.options.filter((id) => SHARED_PROVIDER_ACCESS[id] !== null);

export function supportsSharedProvider(provider: ProviderId): boolean {
  return SHARED_PROVIDER_ACCESS[provider] !== null;
}

/** Whether OwnBot can enforce approval for every native tool of the managed CLI. */
export const PROVIDER_NATIVE_APPROVALS: Readonly<Record<ProviderId, "enforced" | "cli-controlled">> = {
  // Claude calls PreToolUse before every native tool, also inside subagents, and reads no settings files.
  claude: "enforced", codex: "cli-controlled", opencode: "cli-controlled",
  antigravity: "cli-controlled", cursor: "cli-controlled", cline: "cli-controlled",
  kimi: "cli-controlled", devin: "cli-controlled", copilot: "cli-controlled",
  mistral: "cli-controlled", hermes: "cli-controlled", grok: "cli-controlled",
  acp: "cli-controlled", pi: "cli-controlled", inception: "cli-controlled",
  deepseek: "cli-controlled", openrouter: "cli-controlled", muse: "cli-controlled",
};

export const CLI_APPROVAL_LIMIT = "This CLI decides which actions to ask about; OwnBot cannot review the others.";

/** These adapters report account usage through the provider process's stdout. */
export function reportsProviderUsage(provider: string): provider is "claude" | "codex" {
  return provider === "claude" || provider === "codex";
}

/** Keep in sync with the provider sessions that implement ProviderSession.steer. */
export const STEERABLE_PROVIDERS: readonly ProviderId[] = ["claude", "codex", "muse", "pi"];

export const PROVIDER_SKILLS_MODE = {
  claude: "plugin", codex: "workspace",
  opencode: "instructions", antigravity: "instructions", cursor: "instructions", cline: "instructions",
  kimi: "instructions", devin: "instructions", copilot: "instructions", mistral: "instructions",
  hermes: "instructions", grok: "instructions", acp: "instructions", pi: "instructions",
  inception: "instructions", deepseek: "instructions", openrouter: "instructions", muse: "instructions",
} as const satisfies Record<ProviderId, "plugin" | "workspace" | "instructions">;

export const PROVIDER_NAMES: Readonly<Record<ProviderId, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Gemini (Antigravity)",
  cursor: "Cursor",
  cline: "Cline",
  kimi: "Kimi",
  devin: "Devin",
  copilot: "GitHub Copilot",
  mistral: "Mistral",
  hermes: "Hermes",
  grok: "Grok",
  acp: "Custom ACP agent",
  pi: "Pi",
  inception: "Inception",
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
  muse: "Muse",
};

export const ProvidersResponseSchema = z.object({
  providers: z.array(z.object({ id: ProviderIdSchema, name: z.string() })),
});

export const OwnerSubscriptionProviderSchema = z.enum(["claude", "codex", "kimi", "mistral"]);
export const OwnerGatewayProviderSchema = z.enum([...OwnerSubscriptionProviderSchema.options, "copilot", "antigravity"]);
export type OwnerGatewayProvider = z.infer<typeof OwnerGatewayProviderSchema>;
export const OwnerProviderModeSchema = z.enum(["owner_subscription", "owner_api_key"]);
export type OwnerProviderMode = z.infer<typeof OwnerProviderModeSchema>;
export const ModelGatewayProviderSchema = z.enum([...OwnerGatewayProviderSchema.options, "opencode", "pi", "inception", "deepseek", "openrouter"]);
export type ModelGatewayProvider = z.infer<typeof ModelGatewayProviderSchema>;
export const GatewayApiKeyProviderSchema = ModelGatewayProviderSchema.exclude(["claude", "codex", "kimi"]);
export const PersonalGatewayProviderSchema = ModelGatewayProviderSchema;
export type PersonalGatewayProvider = z.infer<typeof PersonalGatewayProviderSchema>;
export const ModelGatewayDeploymentSchema = z.string().regex(/^[a-z0-9-]{1,24}$/);
export const GatewayAccountRevisionSchema = z.number().int().min(1).max(2_147_483_647);
export const ModelGatewayModeSchema = z.enum([...OwnerProviderModeSchema.options, "shared", "personal_gateway"]);
export type ModelGatewayMode = z.infer<typeof ModelGatewayModeSchema>;

// Only these Pi backends have gateway routes. The named key and its value stay on the host.
export const PI_GATEWAY_BACKENDS = {
  ANTHROPIC_API_KEY: "anthropic",
  OPENAI_API_KEY: "openai",
  DEEPSEEK_API_KEY: "deepseek",
  OPENROUTER_API_KEY: "openrouter",
  MISTRAL_API_KEY: "mistral",
  GROQ_API_KEY: "groq",
  CEREBRAS_API_KEY: "cerebras",
  XAI_API_KEY: "xai",
  TOGETHER_API_KEY: "together",
  FIREWORKS_API_KEY: "fireworks",
} as const;
export type PiGatewayBackend = (typeof PI_GATEWAY_BACKENDS)[keyof typeof PI_GATEWAY_BACKENDS];
const piGatewayBackends: ReadonlySet<unknown> = new Set(Object.values(PI_GATEWAY_BACKENDS));
export const PiGatewayBackendSchema = z.custom<PiGatewayBackend>((value) => piGatewayBackends.has(value));
export function piGatewayBackend(name: string): PiGatewayBackend | undefined {
  return Object.hasOwn(PI_GATEWAY_BACKENDS, name) ? PI_GATEWAY_BACKENDS[name as keyof typeof PI_GATEWAY_BACKENDS] : undefined;
}

// Fixed relay destinations also inform the supervisor's proxy policy.
export const ANTHROPIC_GATEWAY_ORIGIN = "https://api.anthropic.com";
export const OPENAI_GATEWAY_ORIGIN = "https://api.openai.com";
export const PI_GATEWAY_UPSTREAMS = {
  anthropic: ANTHROPIC_GATEWAY_ORIGIN,
  openai: OPENAI_GATEWAY_ORIGIN + "/v1",
  deepseek: "https://api.deepseek.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  mistral: "https://api.mistral.ai/v1",
  groq: "https://api.groq.com/openai/v1",
  cerebras: "https://api.cerebras.ai/v1",
  xai: "https://api.x.ai/v1",
  together: "https://api.together.ai/v1",
  fireworks: "https://api.fireworks.ai/inference/v1",
} satisfies Record<PiGatewayBackend, string>;

const inceptionModel = (id: string, name: string, contextWindow: number, maxTokens: number) => ({
  id, name, reasoning: true, input: ["text"], contextWindow, maxTokens,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
// The pinned Pi runtime has no built-in Inception catalog.
export const INCEPTION_MODELS = [inceptionModel("mercury-3", "Mercury 3", 1_000_000, 131_072),
  inceptionModel("mercury-2", "Mercury 2", 128_000, 50_000)];

export const CODEX_GATEWAY_ACCOUNT_ID = "00000000-0000-4000-8000-000000000001";
export const KIMI_GATEWAY_MODEL = "kimi-for-coding";
export const MISTRAL_GATEWAY_MODEL = "mistral-medium-3.5";
export const COPILOT_GATEWAY_MODEL = "gpt-5.4-mini";
/** The gateway CLIs whose computer config is written for the run's model, not for one fixed model. */
export const GatewayModelLaunchProviderSchema = z.enum(["kimi", "mistral", "copilot"]);
/** A catalog model id a gateway CLI's config can carry: no quotes, spaces or line breaks. */
export const GatewayModelIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@\/-]{0,199}$/);
export const ANTIGRAVITY_ACP_DATA_DIR = "antigravity-acp";
export const OWNER_PROVIDER_TERMS_VERSION = 1;
export function ownerProviderTerms(provider: OwnerGatewayProvider): string {
  const company = { claude: "Anthropic", codex: "OpenAI", kimi: "Moonshot AI", mistral: "Mistral AI", copilot: "GitHub", antigravity: "Google" }[provider];
  const acknowledgment = `I have reviewed ${company}’s terms and accept responsibility for this member’s use, charges, and any restrictions on my account.`;
  if (provider === "kimi") return acknowledgment + " Kimi restricts making an account available to others without authorization.";
  if (provider === "mistral") return acknowledgment + " Mistral's consumer terms restrict sharing accounts and credentials.";
  if (provider === "copilot") return acknowledgment + " I accept the OpenAI API terms and charges for Copilot BYOK.";
  if (provider === "antigravity") return acknowledgment + " I accept the Gemini API terms and charges for Antigravity.";
  return acknowledgment;
}
export const DAILY_TOKEN_LIMIT_MAX = 2_147_483_647;
export const DAILY_COST_LIMIT_USD_MIN = 0.01;
export const DAILY_COST_LIMIT_USD_MAX = 10_000;
const UsageQuota = {
  dailyTokenLimit: z.number().int().min(1).max(DAILY_TOKEN_LIMIT_MAX).nullable().optional(),
  dailyCostLimitUsd: z.number().min(DAILY_COST_LIMIT_USD_MIN).max(DAILY_COST_LIMIT_USD_MAX).nullable().optional(),
};
const ProviderQuota = {
  dailyRunLimit: z.number().int().min(1).max(10_000).nullable(),
  concurrentRunLimit: z.number().int().min(1).max(100).nullable(),
  ...UsageQuota,
};
const OwnerGrantModelSchema = z.string().trim().min(1).max(200).nullable();
export const OwnerProviderGrantBodySchema = z.object({
  mode: OwnerProviderModeSchema,
  termsVersion: z.literal(OWNER_PROVIDER_TERMS_VERSION),
  model: OwnerGrantModelSchema.optional(),
  dailyRunLimit: ProviderQuota.dailyRunLimit.optional(),
  concurrentRunLimit: ProviderQuota.concurrentRunLimit.optional(),
  ...UsageQuota,
}).strict();
export type OwnerProviderGrantBody = z.infer<typeof OwnerProviderGrantBodySchema>;
const ProviderUsage = {
  dailyRuns: z.number().int().nonnegative(),
  activeRuns: z.number().int().nonnegative(),
  dailyTokens: z.number().int().nonnegative().optional(),
  dailyCostUsd: z.number().nonnegative().nullable().optional(),
  resetsAt: z.string().datetime(),
};
export const SharedProviderQuotaSchema = z.object(ProviderQuota).strict();
export type SharedProviderQuota = z.infer<typeof SharedProviderQuotaSchema>;
export const SharedProviderUsageSchema = SharedProviderQuotaSchema.extend({
  provider: ModelGatewayProviderSchema,
  mode: z.literal("shared"),
  ...ProviderUsage,
}).strict();
export type SharedProviderUsage = z.infer<typeof SharedProviderUsageSchema>;

export const OwnerProviderUsageSchema = z.object({
  provider: OwnerGatewayProviderSchema,
  mode: OwnerProviderModeSchema,
  model: OwnerGrantModelSchema.optional(),
  ...ProviderQuota,
  ...ProviderUsage,
}).strict();
export type OwnerProviderUsage = z.infer<typeof OwnerProviderUsageSchema>;

export const ProviderUsageQuotaReachedSchema = z.enum(["dailyTokenLimit", "dailyCostLimitUsd"]);
export type ProviderUsageQuotaReached = z.infer<typeof ProviderUsageQuotaReachedSchema>;

export const WorkspaceProviderAccessSchema = z.enum(["host", "shared", "own_sign_in", "owner_subscription", "owner_api_key", "unavailable"]);
export type WorkspaceProviderAccess = z.infer<typeof WorkspaceProviderAccessSchema>;
export const WORKSPACE_PROVIDER_ACCESS_LABELS: Record<WorkspaceProviderAccess, string> = {
  host: "Host account",
  shared: "Team key (shared)",
  own_sign_in: "Personal account",
  owner_subscription: "Owner's subscription",
  owner_api_key: "Owner's API key",
  unavailable: "No workspace access",
};
export const KUBERNETES_CLI_SIGNIN_UNAVAILABLE = "On Kubernetes, ask the operator to provision an isolated home for providers that need a direct CLI sign-in.";
export const CliSignInUnavailableReasonSchema = z.literal("kubernetes_cli_signin_unavailable");

export const GatewaySignInStatusSchema = z.enum(["connecting", "ready", "needs_reconnect"]);
/** A row's state on the settings page; only a stored sign-in that stopped working needs a reconnect. */
export const GatewaySignInAvailabilitySchema = z.object({
  state: z.enum([...GatewaySignInStatusSchema.options, "not_connected"]), canConnect: z.boolean(),
}).strict();

export const WorkspaceProvidersSchema = z.object({
  providers: z.array(z.object({ id: ProviderIdSchema, name: z.string(), access: WorkspaceProviderAccessSchema, personal: z.enum(["signed_out", "connecting", "ready", "unavailable"]).optional(), signInUnavailableReason: CliSignInUnavailableReasonSchema.optional(), gatewaySignIn: GatewaySignInAvailabilitySchema.optional(), ownerUsage: OwnerProviderUsageSchema.optional(), sharedUsage: SharedProviderUsageSchema.optional() })),
});
export type WorkspaceProvider = z.infer<typeof WorkspaceProvidersSchema>["providers"][number];

/** An undefined result leaves the model editable. A null model uses the provider default. */
export function workspaceOwnerModel(provider: WorkspaceProvider | undefined, privateBot = true): string | null | undefined {
  if (provider?.access === "owner_subscription" || provider?.access === "owner_api_key" ||
      (provider?.access === "own_sign_in" && !privateBot && provider.ownerUsage && provider.gatewaySignIn?.state !== "ready")) {
    return provider.ownerUsage?.model ?? null;
  }
}

/** Codex config the locked CLI always gets (sign-in and runs): no analytics, telemetry or update check, file credentials. */
export const CODEX_CONFIG_FLAGS: readonly string[] = [
  "-c", "analytics.enabled=false", "-c", 'otel.metrics_exporter="none"',
  "-c", 'otel.trace_exporter="none"', "-c", 'otel.exporter="none"',
  "-c", "check_for_update_on_startup=false", "-c", 'cli_auth_credentials_store="file"',
  // Ask Codex for reasoning summaries when the selected model supports them.
  "-c", 'model_reasoning_summary="detailed"',
];

/** Arguments shared by the ACP run adapters and account model discovery. */
export const ACP_PROVIDER_ARGS = {
  opencode: ["acp"],
  cursor: ["acp"],
  // ACP uses only the explicit auto-approve override in Cline CLI 3.0.68.
  cline: ["--acp", "--auto-approve", "false"],
  kimi: ["acp"],
  devin: ["acp"],
  copilot: ["--acp", "--no-auto-update"],
  mistral: [],
  hermes: ["acp"],
  grok: ["--no-auto-update", "--permission-mode", "default", "agent", "stdio"],
  antigravity: ["acp", "--gemini-dir=/opt/ownbot/provider-home", `--app-data-dir=${ANTIGRAVITY_ACP_DATA_DIR}`, "--disable-telemetry"],
} as const satisfies Partial<Record<ProviderId, readonly string[]>>;
