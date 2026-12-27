import { and, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { createSecretStore, type GuardedFetch } from "@ownbot/adapters";
import { ApprovalInboxSchema, backgroundJobKey, SecretRequestsResponseSchema, VAULT_REQUEST_EVENT, VaultResponseSchema } from "@ownbot/contracts";
import { apiKeys, archiveBot, createBot, createDb, deleteUsersByIds, findApiKey, insertPolicyRule, jobOutbox, revokeUserAccess,
  runInterrupts, runs as storedRuns, type Db } from "@ownbot/db";
import { createApp } from "@ownbot/server";
import { createCliRuntime } from "@ownbot/runner/executor/cli-runtime.ts";
import { recoverWorkerLeases } from "@ownbot/runner/executor/lease-recovery.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createLogger, setLogger } from "@ownbot/runner/logging/logger.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { createDbSecretRecords } from "@ownbot/runner/services/secrets.ts";
import { createToolRegistry } from "@ownbot/runner/tools/governed.ts";
import { asUser, postRun, runBody, seedActor, signInAs, sseEvents } from "./harness.ts";

const origin = "https://inventory.example.test:8443";
const prompt = { name: "inventory", label: "Inventory API access", origin, auth: { type: "bearer" } };

async function assertAbsentFromDatabase(db: Db, variants: string[]) {
  const tables = await db.execute<{ schemaname: string; tablename: string }>(sql`select schemaname, tablename from pg_tables
    where schemaname <> 'information_schema' and left(schemaname, 3) <> 'pg_' order by schemaname, tablename`);
  for (const { schemaname, tablename } of tables) {
    const rows = await db.execute(sql`select 1 from ${sql.identifier(schemaname)}.${sql.identifier(tablename)} as stored where exists (
      select 1 from unnest(array[${sql.join(variants.map((value) => sql`${value}::text`), sql`, `)}]) as needle(value)
      where strpos(to_jsonb(stored)::text, needle.value) > 0
    ) limit 1`);
    expect(rows, `${schemaname}.${tablename}`).toHaveLength(0);
  }
}

test.skipIf(process.env.VERIFY_DATABASE !== "1").each(["saved", "rotated", "expired", "restarted"] as const)(
  "the protected key flow keeps only sealed bytes when %s", async (scenario) => {
    const handle = createDb();
    const { db } = handle;
    const registry = new RunRegistry({ db });
    const userId = await seedActor(db);
    const other = await seedActor(db);
    await signInAs(db, userId, "admin");
    const bot = await createBot(db, { userId, name: "Inventory", provider: "claude" });
    const secondBot = await createBot(db, { userId, name: "Warehouse", provider: "claude" });
    const foreignBot = await createBot(db, { userId: other, name: "Other inventory", provider: "claude" });
    const threadId = crypto.randomUUID();
    const firstRunId = crypto.randomUUID();
    const encryptionKey = `test-vault-${crypto.randomUUID()}`;
    const secret = `fixture-"+/${crypto.randomUUID()}`;
    const forms = [secret, Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("base64url"),
      encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)];
    const logLines: string[] = [];
    const restore = setLogger(createLogger({ sink: { write: (record) => logLines.push(JSON.stringify(record)) } }));
    const outcomes: unknown[] = [];
    const requests: string[] = [];
    const fetch: GuardedFetch = async (_url, init) => {
      requests.push(init?.method ?? "GET");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${secret}`);
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        for (const byte of Buffer.from(`${forms.join("\n")}\nInventory found`)) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      } });
      return new Response(body, { headers: { etag: forms[1]!, "set-cookie": forms[3]! } });
    };
    const toolRegistry = createToolRegistry({ secretsKey: encryptionKey, vaultFetch: fetch });
    const worker = createRunWorker({
      db, runs: registry, toolRegistry, cliOwner: async (actor) => actor === userId,
      host: { start: async () => {}, stop: async () => {}, completion: Promise.resolve() },
      cliRuntime: () => createCliRuntime({ provider: "claude", async start({ tools }) {
        return { async *turn({ text }) {
          if (text.startsWith("Continue the interrupted turn.")) {
            expect(text).toContain('request_secret returned {"name":"inventory","status":"saved"}');
          } else {
            const outcome = JSON.parse((await tools.call("request_secret", prompt)).text);
            outcomes.push(outcome);
            if (outcome.status !== "saved") { yield { type: "done" }; return; }
          }
          const result = await tools.call("secret_request", { name: prompt.name, method: "GET", url: `${origin}/inventory` });
          outcomes.push(JSON.parse(result.text));
          yield { type: "text", delta: "Inventory check finished." };
          yield { type: "done" };
        }, async answerPermission() {}, async close() {} };
      } }),
    });
    const app = createApp({ db, secretsKey: encryptionKey, toolRegistry });
    const request = (path: string, method = "GET", body?: unknown, actorId = userId) => app.request(path, {
      method, headers: { ...asUser(actorId), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    async function work(runId: string) {
      const payload = { userId, threadId, runId };
      const key = backgroundJobKey({ name: "run.continue", payload });
      const [job] = await db.select({ revision: jobOutbox.revision }).from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, key)));
      if (!job) throw new Error("Missing run job");
      await worker.handlers["run.continue"](payload, { ...job, userId, key });
    }
    const running: Promise<void>[] = [];
    onTestFinished(async () => {
      try {
        await registry.shutdown(1000);
        await Promise.allSettled(running);
        await deleteUsersByIds(db, [userId, other]);
      } finally {
        restore();
        await handle.close();
      }
    });
    await insertPolicyRule(db, { userId, botId: bot.id, effect: "allow", match: { tools: ["request_secret"] }, label: "Allow protected prompts" });
    const stream = await postRun(app, { userId, botId: bot.id, body: runBody({ threadId, runId: firstRunId,
      messages: [{ id: crypto.randomUUID(), role: "user", content: "Check inventory" }],
    }) });
    expect(stream.status).toBe(200);
    running.push(worker.wakeRun({ userId, threadId, runId: firstRunId }));
    let answered = false;
    let approved = false;
    const drive = async (response: Response) => {
      for await (const raw of sseEvents(response)) {
        const frame = raw as unknown as { name?: string; value?: { interruptId?: string } };
        const id = frame.value?.interruptId;
        if (!id) continue;
        if (frame.name === VAULT_REQUEST_EVENT) {
          expect(SecretRequestsResponseSchema.parse(await (await request("/api/vault/requests")).json()).requests)
            .toEqual([expect.objectContaining({ id, botId: bot.id, botName: bot.name, threadId, ...prompt })]);
          expect(ApprovalInboxSchema.parse(await (await request("/api/approvals/inbox")).json()).items).toEqual([]);
          const url = `/api/vault/requests/${id}/answer`;
          for (const response of [await request(url, "POST", {}, other), await request("/api/vault/requests/invalid/answer", "POST", {}),
            await request(`/api/vault/requests/${crypto.randomUUID()}/answer`, "POST", {})]) {
            expect(response.status).toBe(404);
            expect(await response.json()).toEqual({ error: "not_found" });
          }
          if (scenario === "expired") {
            await db.update(runInterrupts).set({ expiresAt: new Date(0) }).where(eq(runInterrupts.id, id));
            expect((await request(url, "POST", { value: secret })).status).toBe(404);
            continue;
          }
          if (scenario === "restarted") {
            await db.update(storedRuns).set({ leaseUntil: new Date(0) }).where(and(eq(storedRuns.threadId, threadId), eq(storedRuns.id, firstRunId)));
            expect(await recoverWorkerLeases(db, userId)).toEqual({ settled: 1, requeued: 0 });
            expect(SecretRequestsResponseSchema.parse(await (await createApp({ db, secretsKey: encryptionKey })
              .request("/api/vault/requests", { headers: asUser(userId) })).json()).requests).toMatchObject([{ id }]);
          }
          const replies = await Promise.all([request(url, "POST", { value: secret }), request(url, "POST", { value: secret })]);
          expect(replies.map(({ status }) => status).sort()).toEqual([204, 404]);
          answered = true;
        }
        if (frame.name === "ownbot.cli.approval") {
          expect(requests).toEqual([]);
          const [key] = VaultResponseSchema.parse(await (await request("/api/vault")).json()).keys;
          expect(key).toMatchObject({ name: prompt.name, origin, botIds: [bot.id], authType: "bearer" });
          const keyPath = `/api/vault/keys/${key!.id}`;
          expect((await request(keyPath, "PATCH", {}, other)).status).toBe(404);
          expect(await findApiKey(db, { userId, botId: secondBot.id }, prompt.name)).toBeUndefined();
          if (scenario === "rotated") {
            expect((await request(keyPath, "PATCH", { value: "fixture-rotated" })).status).toBe(204);
          } else {
            const rule = await request(`/api/bots/${bot.id}/policy-rules`, "POST", { tool: "secret_request", interruptId: id });
            expect(rule.status).toBe(201);
            expect(await rule.json()).toMatchObject({ rule: { match: { tools: ["secret_request"], apiKey: { name: prompt.name, origin } } } });
          }
          expect((await request(`/api/approvals/inbox/${id}/answer`, "POST", { approved: true })).status).toBe(202);
          approved = true;
        }
      }
    };

    await drive(stream);
    if (scenario === "restarted") {
      const [queued] = await db.select({ id: storedRuns.id }).from(storedRuns).where(and(eq(storedRuns.threadId, threadId), eq(storedRuns.status, "queued")));
      expect(queued).toBeDefined();
      const attached = await request(`/api/threads/${threadId}/events?runId=${queued!.id}`);
      // A real restart ends the first run's process. Here the lost lease ends it, and this process plays one run per thread.
      await Promise.all(running);
      running.push(work(queued!.id));
      await drive(attached);
    }
    await Promise.all(running);
    expect(answered).toBe(scenario !== "expired");
    expect(approved).toBe(scenario !== "expired");
    expect(outcomes.at(-1)).toMatchObject(scenario === "expired" ? { status: "expired", name: prompt.name }
      : scenario === "rotated" ? { error: expect.any(String) } : { status: 200, body: expect.stringContaining("Inventory found") });
    expect(requests).toEqual(scenario === "saved" || scenario === "restarted" ? ["GET"] : []);
    for (const value of forms) expect(JSON.stringify([outcomes, logLines])).not.toContain(value);
    await assertAbsentFromDatabase(db, forms);
    if (!answered) return;
    const [row] = await db.select().from(apiKeys).where(eq(apiKeys.userId, userId));
    expect(row?.ciphertext).toMatch(/^v2:/);
    if (!row) throw new Error("Missing sealed key");
    const keyPath = `/api/vault/keys/${row.id}`;
    expect((await request(keyPath, "PATCH", { botIds: [foreignBot.id] })).status).toBe(404);
    expect((await request(keyPath, "PATCH", { botIds: [bot.id, secondBot.id] })).status).toBe(204);
    expect(await findApiKey(db, { userId, botId: secondBot.id }, prompt.name)).toMatchObject({ id: row.id, revision: row.revision + 1 });
    const wrongKey = createSecretStore({ records: createDbSecretRecords(db), encryptionKey: "wrong key" });
    await expect(wrongKey.start()).rejects.toThrow(/key check record|does not match/);
    if (scenario === "rotated") {
      expect(await revokeUserAccess(db, { userId, revokedBy: other })).toBe(true);
    } else if (scenario === "restarted") {
      expect(await archiveBot(db, { userId, botId: bot.id })).toBeDefined();
      expect(await findApiKey(db, { userId, botId: bot.id }, prompt.name)).toBeUndefined();
      expect(await findApiKey(db, { userId, botId: secondBot.id }, prompt.name)).toMatchObject({ id: row.id, revision: row.revision + 2 });
      expect(await archiveBot(db, { userId, botId: secondBot.id })).toBeDefined();
    } else {
      expect((await request(keyPath, "DELETE")).status).toBe(204);
      expect((await request(keyPath, "DELETE")).status).toBe(404);
    }
    expect(await db.select().from(apiKeys).where(eq(apiKeys.userId, userId))).toEqual([]);
  },
);
