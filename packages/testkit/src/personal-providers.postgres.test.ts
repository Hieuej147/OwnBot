import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PersonalProviderFlowSchema, WorkspaceProvidersSchema } from "@ownbot/contracts";
import {
  claimHostOwner, claimProviderAccountWriter, createBot, createThread, getProviderAccount, loadExecutionIntent, providerLoginFlows,
  releaseProviderAccountWriter, sessions, users,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { admitRun } from "@ownbot/runner/executor/admit-run.ts";
import { resolveProviderAccess } from "@ownbot/runner/executor/provider-access.ts";
import { fakePersonalProviderLogin } from "./fixtures/personal-provider-login.ts";
import { asUser, createAgentHarness, signInAs, type AgentHarness } from "./harness.ts";

const login = "/api/me/providers/claude/login";
const disconnect = "/api/me/providers/claude/disconnect";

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

  test("binds the challenge to the actor and browser session and consumes an answer once", async () => {
    const response = await request(a, "POST", login);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const flow = PersonalProviderFlowSchema.parse(await response.json());
    const path = `${login}/${flow.id}`;
    const body = { nonce: flow.nonce, code: "example-rejected-answer" };
    const other = await request(b, "GET", path);
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual({ error: "not_found" });
    expect(other.headers.get("cache-control")).toContain("no-store");
    expect((await request(b, "POST", `${path}/answer`, body)).status).toBe(404);

    const answer = await request(a, "POST", `${path}/answer`, body);
    expect(answer.status).toBe(200);
    expect((await request(a, "POST", `${path}/answer`, body)).status).toBe(404);
    const [stored] = await harness.db.select().from(providerLoginFlows).where(eq(providerLoginFlows.id, flow.id));
    expect(stored?.answeredAt).toBeInstanceOf(Date);
    for (const secret of [body.code, flow.nonce, flow.challenge?.url]) expect(JSON.stringify(stored)).not.toContain(secret);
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

  test("a logout fences stale launches without changing another member's account", async () => {
    const ready = async (actor: string) => {
      const flow = PersonalProviderFlowSchema.parse(await (await request(actor, "POST", login)).json());
      const answer = await request(actor, "POST", `${login}/${flow.id}/answer`, { nonce: flow.nonce, code: "example-answer" });
      expect(PersonalProviderFlowSchema.parse(await answer.json()).state).toBe("ready");
    };
    await ready(b);
    expect((await request(a, "GET", "/api/me/providers/claude/models")).status).toBe(404);
    expect((await request(b, "GET", "/api/me/providers/claude/models")).status).toBe(200);
    const bot = await createBot(harness.db, { userId: a, name: "Private provider", runtimeKind: "cli", provider: "claude" });
    const privateBot = { botId: bot.id, workspacePrivate: bot.memberPrivate };
    const scope = { userId: a, provider: "claude" as const };
    expect(await resolveProviderAccess({ db: harness.db }, a, "claude", privateBot)).toBe("unavailable");
    const unsigned = await createThread(harness.db, { userId: a, botId: bot.id });
    const unsignedRun = crypto.randomUUID();
    await admitRun(harness.db, { actorId: a, bot, thread: unsigned, runId: unsignedRun, userMessages: [] });
    expect((await loadExecutionIntent(harness.db, { userId: a, threadId: unsigned.id, runId: unsignedRun }))?.bot.personalProvider).toBeUndefined();
    await ready(a);
    expect(await resolveProviderAccess({ db: harness.db }, a, "claude", privateBot)).toBe("own_sign_in");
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
    expect(other.providers.find(({ id }) => id === "claude")).toMatchObject({ access: "own_sign_in", personal: "ready" });
    expect((await getProviderAccount(harness.db, { ...scope, userId: b }))?.homeRef).not.toBe(account.homeRef);
    await request(a, "POST", disconnect);
    await request(b, "POST", disconnect);
  });
});
