import type { ActionGateway, ProviderSessionFactory } from "@ownbot/adapter-kit";
import { getAccessibleBot, getPersonalGatewaySelection, getProviderAccount, loadExecutionIntent } from "@ownbot/db";
import { PersonalGatewayProviderSchema, redactCliOutput, type InitiatorKind, type ProviderId } from "@ownbot/contracts";
import { createActionGateway, createDbAuditStore, createDbPolicySource } from "../gateway/gateway.ts";
import { toolPolicyMode } from "../gateway/mode.ts";
import type { RunExecutorDeps } from "./run-executor.ts";
import type { CompleteInput } from "./agent-runtime.ts";
import { governedProviderLaunch } from "./cli-permissions.ts";
import type { CliRunAccess } from "./cli-runtime.ts";
import { OwnerSubscriptionProviderSchema } from "@ownbot/contracts";
import { modelGatewayDeployment, modelGatewayEnabled, type ModelGatewaySelection } from "./model-gateway.ts";
import { resolveProviderAccess } from "./provider-access.ts";

export interface ProviderShortCallInput extends CompleteInput {
  userId: string;
  botId: string;
  provider: ProviderId | null | undefined;
  initiator: InitiatorKind;
  signal?: AbortSignal;
  /** Longer than the default for a call that reads much, such as the group summary. */
  timeoutMs?: number;
  /** The private-chat review may use the same shared providers as a normal member turn. */
  allowSharedReview?: boolean;
  verify?(): Promise<void>;
}

export type ProviderShortCall = (input: ProviderShortCallInput) => Promise<string>;

const SHORT_CALL_TIMEOUT_MS = 15_000;
const MAX_ANSWER_CHARS = 8_192;

export async function runProviderPrompt(
  start: ProviderSessionFactory,
  launch: CliRunAccess["launch"],
  input: ProviderShortCallInput,
  provider: ProviderId,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const session = await start({
    launch: (args, launchSignal) => launch(args, launchSignal, undefined, undefined, input.modelId),
    instructions: `${input.system}\nAnswer briefly in at most ${input.maxOutputTokens} tokens. Do not use tools.`,
    model: input.modelId,
    ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
    noTools: true,
    nativeTools: "ownbot_only",
    tools: {
      list: [],
      call: async () => ({ text: "Tools are disabled.", error: true }),
      mcp: { token: "", request: async () => new Response(null, { status: 403 }) },
    },
    signal,
  });
  try {
    signal.throwIfAborted();
    let answer = "";
    for await (const event of session.turn({ text: input.user, signal })) {
      signal.throwIfAborted();
      if (event.type === "permission") await session.answerPermission(event.request.requestId, false);
      if (event.type === "text") {
        answer += event.delta;
        if (answer.length > MAX_ANSWER_CHARS) throw new Error("Provider answer exceeds the short call limit.");
      }
      if (event.type === "usage") await input.recordLlmCall?.({ ...event.usage, provider });
      if (event.type === "done") return redactCliOutput(answer);
    }
    throw new Error("Provider ended the short call without a result.");
  } finally {
    await session.close();
  }
}

export function createProviderShortCall(
  deps: Pick<RunExecutorDeps, "db" | "cliSandbox" | "cliOwner">,
  sessions: Partial<Record<ProviderId, ProviderSessionFactory>>,
): ProviderShortCall {
  const base = createActionGateway({
    mode: toolPolicyMode(), audit: createDbAuditStore(deps.db), policies: createDbPolicySource(deps.db),
  });
  return async (input) => {
    const { provider } = input;
    const start = provider ? sessions[provider] : undefined;
    if (!provider || !start || !deps.cliSandbox) throw new Error("No CLI provider is available for this short call.");
    const bot = await getAccessibleBot(deps.db, input);
    const deployment = modelGatewayDeployment();
    const available = bot && !bot.archivedAt && bot.provider === provider;
    const personalEligible = available && bot.runtimeKind === "cli" && PersonalGatewayProviderSchema.safeParse(provider).success;
    const intent = personalEligible ? await loadExecutionIntent(deps.db, input) : undefined;
    const pinned = intent?.bot.id === input.botId && intent.bot.provider === provider ? intent.bot.personalProvider : undefined;
    const selected = personalEligible && deployment !== undefined
      ? await getPersonalGatewaySelection(deps.db, { userId: input.userId, provider }, deployment) : undefined;
    const revision = selected?.revision;
    if (selected?.ready === false || (pinned?.mode === "personal_gateway" && (deployment !== pinned.deployment || revision !== pinned.revision))) {
      throw new Error("No CLI provider is available for this short call.");
    }
    const access = revision === undefined && available ? await resolveProviderAccess(deps, input.userId, provider, {
      botId: input.botId, restricted: bot.memberPrivate || bot.memberEdited, workspacePrivate: bot.memberPrivate,
    }) : "unavailable";
    const shared = access === "shared";
    const account = access === "own_sign_in" ? await getProviderAccount(deps.db, { userId: input.userId, provider }) : undefined;
    const ownSignIn = account?.state === "ready" ? account.revision : undefined;
    const modelGateway: ModelGatewaySelection | undefined = revision !== undefined ? { mode: "personal_gateway", revision }
      : shared ? "shared"
      : access === "host" && modelGatewayEnabled() && OwnerSubscriptionProviderSchema.safeParse(provider).success ? "auto" as const : undefined;
    if (revision === undefined && access !== "host" && !ownSignIn && !(shared && (input.allowSharedReview || await deps.cliOwner?.(input.userId)))) {
      throw new Error("No CLI provider is available for this short call.");
    }
    const timeout = AbortSignal.timeout(input.timeoutMs ?? SHORT_CALL_TIMEOUT_MS);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    const gateway: ActionGateway = {
      ...base,
      async govern(scope, action) {
        await input.verify?.();
        return base.govern(scope, {
          ...action,
          async execute(args, permit) {
            signal.throwIfAborted();
            await input.verify?.();
            return action.execute(args, permit);
          },
        });
      },
    };
    const launch = governedProviderLaunch({ scope: input, gateway, sandbox: { lifecycle: deps.cliSandbox, provider, ownSignIn,
      hostAccount: access === "host" && !modelGateway, ...(modelGateway ? { modelGateway } : {}) },
      ...(modelGateway ? { modelGatewayProbe: true } : {}),
      // A helper call gives way: it never takes the slot kept for chat and never waits for one.
      lane: "background", waitMs: 0 });
    try {
      return await runProviderPrompt(start, launch.launch, input, provider, signal);
    } finally {
      await launch.drain?.();
    }
  };
}
