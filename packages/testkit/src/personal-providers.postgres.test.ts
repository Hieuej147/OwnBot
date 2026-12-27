import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PERSONAL_SIGN_IN_PROVIDERS, PersonalProviderFlowSchema, WorkspaceProvidersSchema } from "@ownbot/contracts";
import {
  claimHostOwner, claimProviderAccountWriter, createBot, createThread, getProviderAccount, loadExecutionIntent, providerLoginFlows,
  releaseProviderAccountWriter, sessions, users,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { admitRun } from "@ownbot/runner/executor/admit-run.ts";
import { resolveProviderAccess } from "@ownbot/runner/executor/provider-access.ts";
import { fakePersonalProviderLogin } from "./fixtures/personal-provider-login.ts";
import { asUser, createAgentHarness, signInAs, type AgentHarness } from "./harness.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("personal provider accounts", () => {
  let scratch: ScratchDatabase;
  let harness: AgentHarness;
  let a: string;
  let b: string;
  let removal: { entered: () => void; wait: Promise<void> } | undefined;
  const fake = fakePersonalProviderLogin();
  const request = (userId: string, method: string, path: string, body?: unknown) => harness.app.request(path, {
    method, headers: { ...asUser(userId), "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
  });

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    const db = scratch.handle.db;
    await migrate(db, { migrationsFolder });
    const [owner, memberA, memberB] = await db.insert(users).values([
      { email: "personal-owner@example.test" }, { email: "personal-a@example.test" }, { email: "personal-b@example.test" },
    ]).returning();
    await claimHostOwner(db, owner!.id);
    a = memberA!.id;
    b = memberB!.id;
    await signInAs(db, a);
    await signInAs(db, b);
    harness = createAgentHarness({
      database: scratch.handle,
      personalProviderExecutor: {
        ...fake,
        async execute(provider, command) {
          if (command.action === "remove" && removal) {
            removal.entered();
            await removal.wait;
          }
          return fake.execute(provider, command);
        },
      },
    });
  });

  afterAll(async () => {
    await harness?.close();
    await scratch?.drop();
  });

  test("Custom ACP has no personal sign-in flow", async () => {
    const response = await request(a, "POST", "/api/me/providers/acp/login");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });

  test.each(PERSONAL_SIGN_IN_PROVIDERS)("%s binds sign-in to the actor and session and consumes each answer once", async (provider) => {
    const login = `/api/me/providers/${provider}/login`;
    const response = await request(a, "POST", login);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const flow = PersonalProviderFlowSchema.parse(await response.json());
    const path = `${login}/${flow.id}`;
    const nonce = flow.nonce ?? "0".repeat(64);
    const secret = "example-rejected-answer";
    const body = flow.challenge?.kind === "key" ? { nonce, key: secret } : { nonce, code: secret };
    const other = await request(b, "GET", path);
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual({ error: "not_found" });
    expect(other.headers.get("cache-control")).toContain("no-store");
    expect((await request(b, "POST", `${path}/answer`, body)).status).toBe(404);

    const answer = await request(a, "POST", `${path}/answer`, body);
    expect(answer.status).toBe(flow.nonce ? 200 : 404);
    expect((await request(a, "POST", `${path}/answer`, body)).status).toBe(404);
    const [stored] = await harness.db.select().from(providerLoginFlows).where(eq(providerLoginFlows.id, flow.id));
    if (flow.nonce) expect(stored?.answeredAt).toBeInstanceOf(Date);
    else expect(stored?.answeredAt).toBeNull();
    expect(JSON.stringify(stored)).not.toContain(secret);
    if (flow.nonce) expect(JSON.stringify(stored)).not.toContain(flow.nonce);
    if (flow.challenge && "url" in flow.challenge) expect(JSON.stringify(stored)).not.toContain(flow.challenge.url);
    expect((await request(a, "POST", `${path}/cancel`)).status).toBe(204);

    const newFlow = PersonalProviderFlowSchema.parse(await (await request(a, "POST", login)).json());
    await harness.db.delete(sessions).where(eq(sessions.userId, a));
    await signInAs(harness.db, a);
    expect((await request(a, "GET", `${login}/${newFlow.id}`)).status).toBe(404);
    await harness.db.update(providerLoginFlows).set({ expiresAt: new Date(0) }).where(eq(providerLoginFlows.id, newFlow.id));
    const replacement = PersonalProviderFlowSchema.parse(await (await request(a, "POST", login)).json());
    expect(replacement.id).not.toBe(newFlow.id);
    expect((await request(a, "POST", `${login}/${replacement.id}/cancel`)).status).toBe(204);
  });

  test.each(PERSONAL_SIGN_IN_PROVIDERS)("%s fences stale launches without changing another member's account", async (provider) => {
    const base = `/api/me/providers/${provider}`;
    const login = `${base}/login`;
    const disconnect = `${base}/disconnect`;
    const ready = async (actor: string) => {
      const flow = PersonalProviderFlowSchema.parse(await (await request(actor, "POST", login)).json());
      const path = `${login}/${flow.id}`;
      const nonce = flow.nonce;
      const challenge = flow.challenge;
      let result: Response;
      if (!nonce) {
        fake.approveInBrowser(provider, flow.id);
        result = await request(actor, "GET", path);
      } else {
        const answer = challenge?.kind === "key"
          ? { nonce, key: challenge.named ? "OPENAI_API_KEY=example-key" : "example-key" }
          : { nonce, code: "example-answer" };
        result = await request(actor, "POST", `${path}/answer`, answer);
      }
      expect(PersonalProviderFlowSchema.parse(await result.json()).state).toBe("ready");
    };
    await ready(b);
    expect((await request(a, "GET", `${base}/models`)).status).toBe(404);
    expect((await request(b, "GET", `${base}/models`)).status).toBe(200);
    expect((await request(a, "GET", `${base}/usage`)).status).toBe(404);
    const usage = await request(b, "GET", `${base}/usage`);
    expect(usage.status).toBe(200);
    expect(await usage.json()).toEqual({ windows: [] });
    const bot = await createBot(harness.db, { userId: a, name: "Private provider", runtimeKind: "cli", provider });
    const privateBot = { botId: bot.id, workspacePrivate: bot.memberPrivate };
    const scope = { userId: a, provider };
    expect(await resolveProviderAccess({ db: harness.db }, a, provider, privateBot)).toBe("unavailable");
    const unsigned = await createThread(harness.db, { userId: a, botId: bot.id });
    const unsignedRun = crypto.randomUUID();
    await admitRun(harness.db, { actorId: a, bot, thread: unsigned, runId: unsignedRun, userMessages: [] });
    expect((await loadExecutionIntent(harness.db, { userId: a, threadId: unsigned.id, runId: unsignedRun }))?.bot.personalProvider).toBeUndefined();
    await ready(a);
    expect(await resolveProviderAccess({ db: harness.db }, a, provider, privateBot)).toBe("own_sign_in");
    const account = (await getProviderAccount(harness.db, scope))!;
    const thread = await createThread(harness.db, { userId: a, botId: bot.id });
    const runId = crypto.randomUUID();
    await admitRun(harness.db, { actorId: a, bot, thread, runId, userMessages: [] });
    const queuedScope = { userId: a, threadId: thread.id, runId };
    expect((await loadExecutionIntent(harness.db, queuedScope))?.bot.personalProvider).toEqual({
      mode: "own_sign_in", revision: account.revision,
    });
    const until = new Date(Date.now() + 60_000);
    const first = await claimProviderAccountWriter(harness.db, scope, account.revision, until);
    expect(first).toBeDefined();
    expect(await claimProviderAccountWriter(harness.db, scope, account.revision, until)).toBeUndefined();
    expect((await request(a, "POST", disconnect)).status).toBe(409);
    await releaseProviderAccountWriter(harness.db, scope, first!.writer);

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    removal = { entered: entered.resolve, wait: release.promise };
    const logout = request(a, "POST", disconnect);
    await entered.promise;
    const launch = claimProviderAccountWriter(harness.db, scope, account.revision, until);
    release.resolve();
    expect((await logout).status).toBe(204);
    expect(await launch).toBeUndefined();
    removal = undefined;
    expect(await getProviderAccount(harness.db, scope)).toMatchObject({ state: "signed_out", revision: account.revision + 1 });
    await ready(a);
    expect(await claimProviderAccountWriter(harness.db, scope, account.revision, until)).toBeUndefined();
    expect((await loadExecutionIntent(harness.db, queuedScope))?.bot.personalProvider?.revision).toBe(account.revision);
    const other = WorkspaceProvidersSchema.parse(await (await request(b, "GET", "/api/me/providers")).json());
    expect(other.providers.find(({ id }) => id === provider)).toMatchObject({ access: "own_sign_in", personal: "ready" });
    expect((await getProviderAccount(harness.db, { ...scope, userId: b }))?.homeRef).not.toBe(account.homeRef);
    await request(a, "POST", disconnect);
    await request(b, "POST", disconnect);
  });
});
