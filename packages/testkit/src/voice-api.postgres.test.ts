import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { claimHostOwner, createBot, createThread, hostBotGrants, setVoiceSettings, users } from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { asUser, createAgentHarness, signInAs, type AgentHarness } from "./harness.ts";
import { fakeVoiceWav, startFakeVoiceServer } from "./fake-voice.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("host Voice API", () => {
  let scratch: ScratchDatabase;
  let harness: AgentHarness;
  let upstream: Awaited<ReturnType<typeof startFakeVoiceServer>>;
  let owner: string;
  let admin: string;
  let member: string;
  let outsider: string;
  let bot: string;
  let hidden: string;
  let ownerThread: string;
  let memberThread: string;
  const sampleText = "Private speech input fixture";
  const transcript = "Xin chào, đây là bản ghi thử.";
  const path = "/api/admin/voice";
  const speak = (id = bot, threadId?: string) => "/api/voice/" + id + "/speak" + (threadId ? "?threadId=" + threadId : "");
  const upload = () => "/api/voice/" + bot + "/transcribe";
  const settings = () => ({ endpoint: upstream.endpoint, voice: "default", transcriptionModel: "whisper", speechModel: "speech", language: "vi" });

  function request(actor: string, method: string, path: string, body?: unknown) {
    const binary = body instanceof Uint8Array;
    return harness.app.request(path, {
      method, headers: { ...asUser(actor), "content-type": binary ? "audio/wav" : "application/json", "x-request-id": "voice-fixture" },
      ...(body === undefined ? {} : { body: binary ? body as Uint8Array<ArrayBuffer> : JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    const db = scratch.handle.db;
    await migrate(db, { migrationsFolder });
    harness = createAgentHarness({ database: scratch.handle });
    const actors = await db.insert(users).values(["owner", "admin", "member", "outsider"].map((role) => ({ email: role + "@example.test" }))).returning();
    [owner, admin, member, outsider] = actors.map(({ id }) => id) as [string, string, string, string];
    await claimHostOwner(db, owner);
    await signInAs(db, owner, "owner");
    await signInAs(db, admin, "admin");
    await signInAs(db, member);
    await signInAs(db, outsider, null);
    bot = (await createBot(db, { userId: owner, name: "Shared voice bot", voice: "override" })).id;
    hidden = (await createBot(db, { userId: owner, name: "Private bot" })).id;
    await db.insert(hostBotGrants).values({ userId: member, botId: bot });
    ownerThread = (await createThread(db, { userId: owner, botId: bot })).id;
    memberThread = (await createThread(db, { userId: member, botId: bot })).id;
    upstream = await startFakeVoiceServer({ transcripts: [transcript] });
  });

  afterAll(async () => {
    await upstream?.close();
    await harness?.close();
    await scratch?.drop();
  });

  test("limits settings to host managers, reports disabled and keeps credentials out of responses", async () => {
    expect(await (await request(member, "GET", "/api/voice/status")).json()).toEqual({ enabled: false });
    expect((await request(member, "POST", speak(), { text: sampleText })).status).toBe(409);
    expect((await request(outsider, "GET", "/api/voice/status")).status).toBe(403);
    expect((await harness.app.request("/api/voice/status")).status).toBe(401);
    expect((await request(member, "PUT", path, settings())).status).toBe(404);
    expect((await request(admin, "PUT", path, settings())).status).toBe(200);
    expect((await request(owner, "POST", path + "/test", settings())).status).toBe(200);
    await setVoiceSettings(harness.db, { ...settings(), ciphertext: "sealed-test-secret" });
    expect(await (await request(owner, "GET", path)).json()).toEqual({ config: { ...settings(), hasKey: true } });
    expect((await request(owner, "DELETE", path)).status).toBe(204);
    expect((await request(owner, "PUT", path, settings())).status).toBe(200);
  });

  test("checks both bot grants and owned thread IDs with a hidden 404", async () => {
    for (const target of [speak("bad-id"), speak(crypto.randomUUID()), speak(hidden), speak(bot, ownerThread), speak(bot, "bad-id")]) {
      const response = await request(member, "POST", target, { text: sampleText });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
    expect((await request(member, "POST", speak(bot, memberThread), { text: sampleText })).status).toBe(200);
    expect(upstream.spoken.at(-1)?.voice).toBe("override");
  });

  test("bounds media, duration, utterances and budgets while logging metadata only", async () => {
    expect((await request(member, "POST", upload(), { audio: "fake" })).status).toBe(400);
    expect((await request(member, "POST", upload(), fakeVoiceWav(30_001))).status).toBe(413);
    expect((await request(member, "POST", speak(), { text: "x".repeat(2001) })).status).toBe(400);
    const logs = captureLogs();
    try {
      const result = await request(member, "POST", upload(), fakeVoiceWav(250));
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ text: transcript });
      await request(owner, "POST", speak(), { text: sampleText });
      expect(logs.events).toContainEqual({ event: "voice.completed", status: 200, bytes: 8044, durationMs: 250 });
      expect(logs.output()).not.toContain(transcript);
      expect(logs.output()).not.toContain(sampleText);
      expect(logs.output()).toContain("voice-fixture");
    } finally {
      logs.restore();
    }
    for (let attempt = 0; attempt < 27; attempt++) await request(member, "POST", upload(), new Uint8Array(8));
    expect((await request(member, "POST", upload(), new Uint8Array(8))).status).toBe(429);
  });

  test("maps a failed speech server to a fixed error without logging the upstream response", async () => {
    const server = await startFakeVoiceServer({ transcripts: [], refuseSpeech: true });
    const logs = captureLogs();
    try {
      await request(owner, "PUT", path, { ...settings(), endpoint: server.endpoint });
      const result = await request(owner, "POST", speak(), { text: sampleText });
      expect(result.status).toBe(502);
      expect(await result.json()).toEqual({ error: "voice_provider_unavailable" });
      expect(logs.output()).not.toContain("fake-private-upstream-details");
      expect(logs.output()).not.toContain(sampleText);
    } finally {
      logs.restore();
      await request(owner, "DELETE", path);
      await server.close();
    }
  });
});
