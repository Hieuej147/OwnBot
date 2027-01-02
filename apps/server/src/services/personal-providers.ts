import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  GatewaySignInResultSchema, GatewaySignInStatusResultSchema, ModelGatewayProviderSchema, OwnerGatewayProviderSchema, PersonalGatewayProviderSchema, PERSONAL_PROVIDER_LOGIN_TTL_MS, PersonalProviderExecutorResultSchema, ProviderIdSchema, ProviderModelsSchema, ProviderUsageWindowSchema,
  type GatewaySignInAnswer, type GatewaySignInCommand, type GatewaySignInFlow, type GatewaySignInStatusResult,
  type ModelGatewayProvider, type PersonalGatewayProvider, type ModelGatewayMode, type PersonalProviderAnswer, type PersonalProviderExecutorCommand, type PersonalProviderExecutorResult, type PersonalProviderFlow, type PersonalProviderHome, type ProviderId, type ProviderModels, type ProviderUsageWindow,
} from "@ownbot/contracts";
import {
  claimProviderAccountWriter, getPersonalGatewaySelection, getOwnerProviderGrant, hasMemberProvider, releaseProviderAccountWriter, consumeProviderLoginNonce, deleteProviderLoginFlow, getProviderAccount, getProviderLoginFlow, insertProviderLoginFlow,
  lockProviderAccount, personalProviderHome, updateProviderAccount, withProviderAccountTransaction,
  type Db, type DbTransaction, type ProviderAccount, type ProviderLoginFlowRecord,
} from "@ownbot/db";
import { listPersonalGatewayCatalog, modelGatewayDeployment, modelGatewayEnabled, sendGatewaySignIn } from "@ownbot/runner/executor/model-gateway.ts";
import { z } from "zod";
import { ProviderSettingsError } from "./provider-settings.ts";

type Actor = { userId: string; credentialId: string; checkCredential: (tx?: DbTransaction) => Promise<boolean> };
const hidden = () => new ProviderSettingsError("not_found");
const conflict = () => new ProviderSettingsError("provider_conflict");
const unavailable = () => new ProviderSettingsError("provider_unavailable");

export function matchesPersonalProviderNonce(flow: Pick<ProviderLoginFlowRecord, "answeredAt">, expected: string, supplied: string) {
  return flow.answeredAt === null && expected.length === supplied.length &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(supplied));
}

export interface PersonalProviderExecutor {
  available(): Promise<ProviderId[]>;
  execute(id: ProviderId, command: PersonalProviderExecutorCommand): Promise<PersonalProviderExecutorResult>;
  models(id: ProviderId, home: PersonalProviderHome): Promise<ProviderModels>;
  usage(id: ProviderId, home: PersonalProviderHome): Promise<ProviderUsageWindow[]>;
}

export function createPersonalProviderExecutor(options?: { url: string; token: string; fetch?: typeof fetch }, kubernetesSignIn?: () => never): PersonalProviderExecutor {
  async function request(path: string, command?: PersonalProviderExecutorCommand | PersonalProviderHome) {
    if (!options) {
      kubernetesSignIn?.();
      throw unavailable();
    }
    const response = await (options.fetch ?? fetch)(new URL(path, options.url), {
      method: command ? "POST" : "GET",
      headers: { authorization: `Bearer ${options.token}`, ...(command ? { "content-type": "application/json" } : {}) },
      ...(command ? { body: JSON.stringify(command) } : {}),
      signal: AbortSignal.timeout(path.endsWith("/models") ? 130_000 : 45_000), redirect: "error", cache: "no-store",
    }).catch(() => undefined);
    if (!response?.ok) {
      await response?.body?.cancel();
      throw response?.status === 409 ? conflict() : unavailable();
    }
    return response.json().catch(() => null);
  }
  return {
    async available() {
      if (!options) return [];
      const schema = z.array(ProviderIdSchema);
      return schema.parse(await request("/providers/personal"));
    },
    async models(id, home) {
      const result = ProviderModelsSchema.safeParse(await request(`/providers/personal/${id}/models`, home));
      if (!result.success) throw unavailable();
      return result.data;
    },
    async usage(id, home) {
      const result = z.object({ windows: z.array(ProviderUsageWindowSchema).max(2) }).safeParse(
        await request(`/providers/personal/${id}/usage/read`, home));
      if (!result.success) throw unavailable();
      return result.data.windows;
    },
    async execute(id: ProviderId, command: PersonalProviderExecutorCommand) {
      const result = PersonalProviderExecutorResultSchema.safeParse(await request(`/providers/personal/${id}`, command));
      if (!result.success) throw unavailable();
      return result.data;
    },
  };
}

export function createPersonalProviders({ db, executor, signingKey, ownerCatalog, kubernetesSignIn, now = Date.now }: {
  db: Db;
  executor: ReturnType<typeof createPersonalProviderExecutor>;
  signingKey: string;
  kubernetesSignIn?: (() => never) | undefined;
  /** The models the owner's account offers through the model gateway. */
  ownerCatalog: (provider: ModelGatewayProvider, mode?: ModelGatewayMode) => Promise<ProviderModels | undefined>;
  now?: () => number;
}) {
  const nonce = (flow: ProviderLoginFlowRecord) => createHmac("sha256", signingKey)
    .update(JSON.stringify(["ownbot.personal-provider.answer.v1", flow.id, flow.userId, flow.provider, flow.credentialId, flow.homeGeneration]))
    .digest("hex");

  async function remove(tx: DbTransaction, account: ProviderAccount, flowId?: string) {
    await executor.execute(account.provider, { action: "remove", home: personalProviderHome(account), ...(flowId ? { flowId } : {}) });
    await deleteProviderLoginFlow(tx, account);
    return updateProviderAccount(tx, account, { state: "signed_out", writer: null, writerExpiresAt: null });
  }

  function envelope(account: ProviderAccount, flow: ProviderLoginFlowRecord) {
    return { home: personalProviderHome(account), flowId: flow.id, expiresAt: flow.expiresAt.getTime() };
  }

  async function settle(tx: DbTransaction, actor: Actor, account: ProviderAccount, flow: ProviderLoginFlowRecord,
    result: PersonalProviderExecutorResult): Promise<PersonalProviderFlow> {
    if (flow.expiresAt.getTime() <= now() || !await actor.checkCredential(tx)) result = { state: "failed" };
    if (result.state === "ready") {
      result = await executor.execute(account.provider, { ...envelope(account, flow), action: "confirm" });
    }
    const { state, challenge } = result;
    if (state === "ready") {
      await deleteProviderLoginFlow(tx, account);
      await updateProviderAccount(tx, account, { state: "ready", writer: null, writerExpiresAt: null });
    } else if (state === "failed") {
      await remove(tx, account, flow.id);
    }
    const canAnswer = !flow.answeredAt && (challenge?.kind === "key" || (challenge?.kind === "url" && challenge.acceptsCode));
    return {
      id: flow.id, expiresAt: flow.expiresAt.getTime(), state,
      ...(state === "connecting" && challenge ? { challenge } : {}),
      ...(state === "connecting" && canAnswer ? { nonce: nonce(flow) } : {}),
    };
  }

  async function gatewayModels(userId: string, provider: ProviderId) {
    const deployment = modelGatewayDeployment();
    const personal = PersonalGatewayProviderSchema.safeParse(provider);
    if (deployment === undefined || !personal.success) return;
    const selected = await getPersonalGatewaySelection(db, { userId, provider }, deployment);
    if (!selected) return;
    if (!selected.ready) throw unavailable();
    const models = await listPersonalGatewayCatalog({ userId, provider: personal.data, credentialRevision: selected.revision }).catch(() => undefined);
    if (!models) throw unavailable();
    return models;
  }

  return {
    gatewayModels,
    available: () => executor.available().catch((): ProviderId[] => []),
    async status(userId: string, provider: ProviderId) {
      const scope = { userId, provider };
      const account = await getProviderAccount(db, scope);
      if (account?.state !== "connecting") return account?.state ?? "signed_out";
      const flow = await getProviderLoginFlow(db, scope);
      return flow && flow.expiresAt.getTime() > now() ? "connecting" as const : "signed_out" as const;
    },
    async models(userId: string, provider: ProviderId, owner = false) {
      const scope = { userId, provider };
      const gateway = await gatewayModels(userId, provider);
      if (gateway) return gateway;
      if (owner) throw hidden();
      const account = await getProviderAccount(db, scope);
      if (account?.state !== "ready") {
        const gateway = ModelGatewayProviderSchema.safeParse(provider);
        if (!modelGatewayEnabled() || !gateway.success) throw hidden();
        const ownerProvider = OwnerGatewayProviderSchema.safeParse(provider);
        const grant = ownerProvider.success ? await getOwnerProviderGrant(db, userId, ownerProvider.data) : undefined;
        if (!grant && !await hasMemberProvider(db, provider)) throw hidden();
        const models = await ownerCatalog(gateway.data, grant?.mode ?? "shared").catch(() => undefined);
        if (!models) throw unavailable();
        return models;
      }
      const time = now();
      const claim = await claimProviderAccountWriter(db, scope, account.revision, new Date(time + 180_000), new Date(time));
      if (!claim) throw conflict();
      const models = await executor.models(provider, personalProviderHome(account));
      await releaseProviderAccountWriter(db, scope, claim.writer);
      return models;
    },
    async usage(userId: string, provider: ProviderId) {
      const account = await getProviderAccount(db, { userId, provider });
      if (account?.state !== "ready") throw hidden();
      const windows = await executor.usage(provider, personalProviderHome(account));
      const latest = await getProviderAccount(db, { userId, provider });
      if (latest?.revision !== account.revision) throw hidden();
      return { windows };
    },
    async start(actor: Actor, provider: ProviderId) {
      kubernetesSignIn?.();
      const scope = { userId: actor.userId, provider };
      return withProviderAccountTransaction(db, scope, async (tx) => {
        let account = (await lockProviderAccount(tx, scope, true))!;
        const active = await getProviderLoginFlow(tx, scope);
        if (active && active.expiresAt.getTime() > now()) {
          if (active.credentialId !== actor.credentialId) throw conflict();
          return settle(tx, actor, account, active, await executor.execute(provider, { action: "poll", ...envelope(account, active) }));
        }
        if (account.state === "ready" || (!active && account.writerExpiresAt && account.writerExpiresAt.getTime() > now())) throw conflict();
        if (active) account = await remove(tx, account, active.id);
        const id = crypto.randomUUID();
        const expiresAt = new Date(now() + PERSONAL_PROVIDER_LOGIN_TTL_MS);
        account = await updateProviderAccount(tx, account, {
          homeRef: crypto.randomUUID(), homeGeneration: account.homeGeneration + 1, state: "connecting", writer: id, writerExpiresAt: expiresAt,
        });
        const flow = await insertProviderLoginFlow(tx, {
          ...scope, id, credentialId: actor.credentialId, homeGeneration: account.homeGeneration,
          accountRevision: account.revision, expiresAt,
        });
        // Keep the flow visible for cleanup even if the supervisor timed out after starting it.
        const result = await executor.execute(provider, { action: "start", ...envelope(account, flow) }).catch(() => ({ state: "connecting" } as const));
        return settle(tx, actor, account, flow, result);
      });
    },
    async flow(actor: Actor, provider: ProviderId, id: string, action: "poll" | "cancel" | PersonalProviderAnswer) {
      const scope = { userId: actor.userId, provider };
      const result = await withProviderAccountTransaction(db, scope, async (tx) => {
        const account = await lockProviderAccount(tx, scope);
        const flow = await getProviderLoginFlow(tx, scope);
        if (!account || !flow || flow.id !== id || flow.credentialId !== actor.credentialId || account.writer !== flow.id ||
            account.revision !== flow.accountRevision || account.homeGeneration !== flow.homeGeneration) throw hidden();
        if (flow.expiresAt.getTime() <= now()) {
          await remove(tx, account, flow.id);
          return undefined;
        }
        if (!await actor.checkCredential(tx)) throw hidden();
        if (action === "cancel") {
          await remove(tx, account, flow.id);
          return { id, expiresAt: flow.expiresAt.getTime(), state: "failed" as const };
        }
        const input = envelope(account, flow);
        if (action === "poll") return settle(tx, actor, account, flow, await executor.execute(provider, { action, ...input }));
        if (!matchesPersonalProviderNonce(flow, nonce(flow), action.nonce)) throw hidden();
        const consumed = await consumeProviderLoginNonce(tx, flow, new Date(now()));
        if (!consumed) throw hidden();
        const response = await executor.execute(provider, "key" in action
          ? { action: "save_key", ...input, key: action.key }
          : { action: "answer", ...input, code: action.code }).catch(() => null);
        // The remote process may have received the answer even if the reply was lost.
        return response ? settle(tx, actor, account, consumed, response) : null;
      });
      if (result === undefined) throw hidden();
      if (result === null) throw unavailable();
      return result;
    },
    async disconnect(userId: string, provider: ProviderId) {
      const scope = { userId, provider };
      await withProviderAccountTransaction(db, scope, async (tx) => {
        const account = await lockProviderAccount(tx, scope);
        if (!account || account.state === "signed_out") return;
        if (account.state === "connecting" || (account.writerExpiresAt && account.writerExpiresAt.getTime() > now())) throw conflict();
        await remove(tx, account);
      });
    },
  };
}

export type PersonalProviders = ReturnType<typeof createPersonalProviders>;

export function createPersonalGatewaySignIn(send = sendGatewaySignIn, key: string | Buffer = randomBytes(32)) {
  // All API replicas derive the same binding for the authenticated session.
  const digest = (value: string[]) => createHmac("sha256", key)
    .update(JSON.stringify(["ownbot.gateway-sign-in", ...value])).digest("hex");
  const session = (actor: Actor) => digest(["session", actor.userId, actor.credentialId]);
  const nonce = (binding: string, provider: PersonalGatewayProvider, flowId: string) =>
    digest(["answer", binding, provider, flowId]);

  async function request(command: GatewaySignInCommand, signal: AbortSignal) {
    const response = await send(command, signal).catch(() => undefined);
    if (!response?.ok) {
      await response?.body?.cancel().catch(() => undefined);
      if (response?.status === 404) throw hidden();
      if (response?.status === 409) throw conflict();
      throw unavailable();
    }
    return response;
  }

  async function flowRequest(actor: Actor, provider: PersonalGatewayProvider,
    action: "start" | "poll" | GatewaySignInAnswer, signal: AbortSignal, flowId?: string): Promise<GatewaySignInFlow> {
    if (!await actor.checkCredential()) throw hidden();
    const binding = session(actor);
    const scope = { userId: actor.userId, provider, session: binding };
    let command: GatewaySignInCommand;
    if (action === "start") command = { ...scope, action };
    else if (!flowId) throw hidden();
    else if (action === "poll") command = { ...scope, action, flowId };
    else {
      if (!matchesPersonalProviderNonce({ answeredAt: null }, nonce(binding, provider, flowId), action.nonce)) throw hidden();
      command = { ...scope, action: "answer", flowId, answer: action };
    }
    const response = await request(command, signal);
    const parsed = GatewaySignInResultSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw unavailable();
    const flow = parsed.data;
    return flow.state === "connecting" && flow.challenge && flow.challenge.kind !== "device"
      ? { ...flow, nonce: nonce(binding, provider, flow.id) } : flow;
  }

  return {
    async status(actor: Actor, signal: AbortSignal): Promise<GatewaySignInStatusResult> {
      const response = await request({ action: "status", userId: actor.userId, session: session(actor) }, signal).catch(() => undefined);
      const parsed = GatewaySignInStatusResultSchema.safeParse(await response?.json().catch(() => null));
      return parsed.data ?? {};
    },
    start: (actor: Actor, provider: PersonalGatewayProvider, signal: AbortSignal) => flowRequest(actor, provider, "start", signal),
    flow: (actor: Actor, provider: PersonalGatewayProvider, flowId: string, action: "poll" | GatewaySignInAnswer, signal: AbortSignal) =>
      flowRequest(actor, provider, action, signal, flowId),
    async cancel(actor: Actor, provider: PersonalGatewayProvider, flowId: string, signal: AbortSignal) {
      if (!await actor.checkCredential()) throw hidden();
      await request({ action: "cancel", userId: actor.userId, provider, session: session(actor), flowId }, signal);
    },
    async disconnect(actor: Actor, provider: PersonalGatewayProvider, signal: AbortSignal) {
      if (!await actor.checkCredential()) throw hidden();
      await request({ action: "disconnect", userId: actor.userId, provider, session: session(actor) }, signal);
    },
  };
}
