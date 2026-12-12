import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { BOT_MEMORY_MAX_CHARACTERS, BotMemoryListSchema, ESSENTIAL_MEMORY_BUDGET_BYTES } from "@ownbot/contracts";
import { botMemories, botMemoriesForSite, deleteUsersByIds, searchBotMemories, siteLookupHosts } from "@ownbot/db";
import { seedBot } from "@ownbot/db/test-seed";
import { type AgentHarness, asUser, createAgentHarness, seedActor } from "@ownbot/testkit";

const enabled = process.env.VERIFY_DATABASE === "1";

describe.skipIf(!enabled)("a bot's memory", () => {
  let harness: AgentHarness;
  const actors: string[] = [];

  beforeAll(() => {
    harness = createAgentHarness();
  });

  afterAll(async () => {
    if (!harness) return;
    await deleteUsersByIds(harness.db, actors);
    await harness.handle.close();
  });

  async function owner() {
    const userId = await seedActor(harness.db);
    actors.push(userId);
    const bot = await seedBot(harness.db, { userId });
    return { userId, botId: bot.id };
  }

  const api = (userId: string, method: string, path: string, body?: unknown) => Promise.resolve(harness.app.request(path, {
    method, headers: { "content-type": "application/json", ...asUser(userId) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));

  async function list(userId: string, botId: string) {
    const response = await api(userId, "GET", `/api/bots/${botId}/memories`);
    expect(response.status).toBe(200);
    return BotMemoryListSchema.parse(await response.json());
  }

  async function add(userId: string, botId: string, body: Record<string, unknown>) {
    return api(userId, "POST", `/api/bots/${botId}/memories`, body);
  }

  async function addOk(userId: string, botId: string, body: Record<string, unknown>) {
    const response = await add(userId, botId, body);
    expect(response.status).toBe(201);
    return (await response.json() as { memory: { id: string; inclusion: string; site: string | null } }).memory;
  }

  test("the person's memories are theirs, essential first then newest, with the limit and the budget", async () => {
    const { userId, botId } = await owner();
    expect(await list(userId, botId)).toEqual({ memories: [], limit: 64, essentialBytes: 2, essentialBudgetBytes: ESSENTIAL_MEMORY_BUDGET_BYTES });
    await addOk(userId, botId, { text: "Prefers short answers" });
    await addOk(userId, botId, { text: "Uses pnpm", inclusion: "searchable" });
    await addOk(userId, botId, { text: "  Lives in Hà Nội  " });
    const listed = await list(userId, botId);
    expect(listed.memories.map((memory) => [memory.text, memory.inclusion, memory.origin, memory.userControlled])).toEqual([
      ["Lives in Hà Nội", "essential", "manual", true],
      ["Prefers short answers", "essential", "manual", true],
      ["Uses pnpm", "searchable", "manual", true],
    ]);
    expect(listed.essentialBytes).toBe(new TextEncoder().encode(JSON.stringify(["Lives in Hà Nội", "Prefers short answers"])).length);
  });

  test("one text once, ignoring case, on add and on edit", async () => {
    const { userId, botId } = await owner();
    await addOk(userId, botId, { text: "Likes tea" });
    const other = await addOk(userId, botId, { text: "Likes coffee" });
    const duplicate = await add(userId, botId, { text: "likes TEA" });
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({ error: "memory_duplicate" });
    const edited = await api(userId, "PATCH", `/api/bots/${botId}/memories/${other.id}`, { text: "LIKES tea" });
    expect(edited.status).toBe(409);
  });

  test("a bot keeps at most its memory limit, which the person sets between 16 and 200", async () => {
    const { userId, botId } = await owner();
    expect((await api(userId, "PATCH", `/api/bots/${botId}`, { memoryLimit: 15 })).status).toBe(400);
    expect((await api(userId, "PATCH", `/api/bots/${botId}`, { memoryLimit: 201 })).status).toBe(400);
    const patched = await api(userId, "PATCH", `/api/bots/${botId}`, { memoryLimit: 16 });
    expect((await patched.json() as { bot: { memoryLimit: number } }).bot.memoryLimit).toBe(16);
    for (let index = 0; index < 16; index += 1) await addOk(userId, botId, { text: `Fact ${index}`, inclusion: "searchable" });
    const full = await add(userId, botId, { text: "One too many" });
    expect(full.status).toBe(409);
    expect(await full.json()).toEqual({ error: "memory_limit" });
    expect((await list(userId, botId)).limit).toBe(16);
  });

  test("the memory review setting round-trips and accepts only the available intervals", async () => {
    const { userId, botId } = await owner();
    const path = `/api/bots/${botId}`;
    expect((await api(userId, "PATCH", path, { memoryReviewInterval: 15 })).status).toBe(400);
    for (const interval of [10, 20, 40, 0]) {
      const patched = await api(userId, "PATCH", path, { memoryReviewInterval: interval });
      expect(patched.status).toBe(200);
      expect(await patched.json()).toMatchObject({ bot: { memoryReviewInterval: interval } });
    }
    const listed = await api(userId, "GET", "/api/bots");
    expect(await listed.json()).toMatchObject({
      bots: expect.arrayContaining([expect.objectContaining({ id: botId, memoryReviewInterval: 0 })]),
    });
  });

  test("past the essential byte budget a new fact is searchable and an explicit essential is refused", async () => {
    const { userId, botId } = await owner();
    const long = (index: number) => `${String(index).padStart(2, "0")}${"ữ".repeat(BOT_MEMORY_MAX_CHARACTERS - 2)}`;
    const bytesPerFact = new TextEncoder().encode(JSON.stringify(long(0))).length + 1;
    const fittingCount = Math.floor((ESSENTIAL_MEMORY_BUDGET_BYTES - 1) / bytesPerFact);
    for (let index = 0; index < fittingCount; index += 1) expect((await addOk(userId, botId, { text: long(index) })).inclusion).toBe("essential");
    expect((await addOk(userId, botId, { text: long(fittingCount) })).inclusion).toBe("searchable");
    const refused = await add(userId, botId, { text: long(fittingCount + 1), inclusion: "essential" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "essential_budget" });
    const listed = await list(userId, botId);
    expect(listed.essentialBytes).toBeLessThanOrEqual(ESSENTIAL_MEMORY_BUDGET_BYTES);
    const searchable = listed.memories.find((memory) => memory.inclusion === "searchable")!;
    expect((await api(userId, "PATCH", `/api/bots/${botId}/memories/${searchable.id}`, { inclusion: "essential" })).status).toBe(409);
    // Editing an essential memory in place counts it once, not twice.
    const essential = listed.memories.find((memory) => memory.inclusion === "essential")!;
    expect((await api(userId, "PATCH", `/api/bots/${botId}/memories/${essential.id}`, { text: `${essential.text.slice(0, 400)}` })).status).toBe(200);
  });

  test("older essential facts remain readable and open to metadata edits over the current budget", async () => {
    const { userId, botId } = await owner();
    const legacyFacts = Array.from({ length: 4 }, (_, index) => ({
      userId, botId, text: `${index}${"<".repeat(499)}`, origin: "manual" as const,
      inclusion: "essential" as const, userControlled: true,
    }));
    const [original] = await harness.db.insert(botMemories).values(legacyFacts).returning();
    const listed = await list(userId, botId);
    expect(listed.memories).toHaveLength(legacyFacts.length);
    expect(listed.essentialBytes).toBeGreaterThan(listed.essentialBudgetBytes);

    const edited = await api(userId, "PATCH", `/api/bots/${botId}/memories/${original!.id}`, { site: "example.test" });
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({ memory: { text: original!.text, inclusion: "essential", site: "example.test" } });
  });

  test("edit keeps unspecified fields, a site is normalized, null clears it, a bad host is refused", async () => {
    const { userId, botId } = await owner();
    const memory = await addOk(userId, botId, { text: "Log in with the work account", site: "https://WWW.Example.com/login" });
    expect(memory.site).toBe("example.com");
    expect((await add(userId, botId, { text: "Local", site: "localhost" })).status).toBe(400);
    expect((await add(userId, botId, { text: "Empty", site: "" })).status).toBe(400);
    const moved = await api(userId, "PATCH", `/api/bots/${botId}/memories/${memory.id}`, { inclusion: "searchable" });
    expect(await moved.json()).toMatchObject({ memory: { text: "Log in with the work account", site: "example.com", inclusion: "searchable" } });
    const cleared = await api(userId, "PATCH", `/api/bots/${botId}/memories/${memory.id}`, { site: null });
    expect(await cleared.json()).toMatchObject({ memory: { site: null } });
    expect((await api(userId, "PATCH", `/api/bots/${botId}/memories/${memory.id}`, {})).status).toBe(400);
    expect((await add(userId, botId, { text: "x".repeat(501) })).status).toBe(400);
    expect((await add(userId, botId, { text: "   " })).status).toBe(400);
  });

  test("another person's bot or memory, a malformed id and a deleted memory are a masked 404; an archived bot is read-only", async () => {
    const { userId, botId } = await owner();
    const stranger = await owner();
    const memory = await addOk(userId, botId, { text: "Private fact" });
    expect((await api(stranger.userId, "GET", `/api/bots/${botId}/memories`)).status).toBe(404);
    expect((await add(stranger.userId, botId, { text: "Sneaky" })).status).toBe(404);
    expect((await api(stranger.userId, "PATCH", `/api/bots/${stranger.botId}/memories/${memory.id}`, { text: "Changed" })).status).toBe(404);
    expect((await api(stranger.userId, "DELETE", `/api/bots/${stranger.botId}/memories/${memory.id}`)).status).toBe(404);
    expect((await api(userId, "GET", "/api/bots/not-a-uuid/memories")).status).toBe(404);
    expect((await api(userId, "DELETE", `/api/bots/${botId}/memories/not-a-uuid`)).status).toBe(404);
    expect((await api(userId, "DELETE", `/api/bots/${botId}/memories/${memory.id}`)).status).toBe(204);
    expect((await api(userId, "DELETE", `/api/bots/${botId}/memories/${memory.id}`)).status).toBe(404);

    await addOk(userId, botId, { text: "Kept after archive" });
    expect((await api(userId, "DELETE", `/api/bots/${botId}`)).status).toBe(204);
    expect((await list(userId, botId)).memories.map((entry) => entry.text)).toEqual(["Kept after archive"]);
    const refused = await add(userId, botId, { text: "After archive" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "bot_archived" });
  });

  test("search finds any word in any language, best match first, else a part of a word; only this bot's", async () => {
    const { userId, botId } = await owner();
    const other = await owner();
    await addOk(userId, botId, { text: "Người dùng thích cà phê sữa đá", inclusion: "searchable" });
    await addOk(userId, botId, { text: "Sống ở Hà Nội", inclusion: "searchable" });
    await addOk(userId, botId, { text: "Cà phê đen không đường, cà phê phin", inclusion: "searchable" });
    await addOk(other.userId, other.botId, { text: "Cà phê của người khác" });
    const scope = { userId, botId };
    const coffee = await searchBotMemories(harness.db, { ...scope, query: "cà phê" });
    expect(coffee.map((row) => row.text)).toEqual(["Cà phê đen không đường, cà phê phin", "Người dùng thích cà phê sữa đá"]);
    expect((await searchBotMemories(harness.db, { ...scope, query: "trà hay sữa" })).map((row) => row.text)).toEqual(["Người dùng thích cà phê sữa đá"]);
    // No whole word matches: a part of one does, ignoring case.
    expect((await searchBotMemories(harness.db, { ...scope, query: "nộ" })).map((row) => row.text)).toEqual(["Sống ở Hà Nội"]);
    expect(await searchBotMemories(harness.db, { ...scope, query: "100%_" })).toEqual([]);
    expect(await searchBotMemories(harness.db, { ...scope, query: "   " })).toEqual([]);
    expect(await searchBotMemories(harness.db, { ...scope, query: "cà", limit: 1 })).toHaveLength(1);
  });

  test("a website's memories: its host and the domains above it, most specific first, essential ones left out", async () => {
    expect(siteLookupHosts("a.docs.example.com")).toEqual(["a.docs.example.com", "docs.example.com", "example.com"]);
    const { userId, botId } = await owner();
    await addOk(userId, botId, { text: "Docs need the beta flag", site: "docs.example.com", inclusion: "searchable" });
    await addOk(userId, botId, { text: "Example uses SSO", site: "example.com", inclusion: "searchable" });
    await addOk(userId, botId, { text: "Always on example", site: "example.com", inclusion: "essential" });
    await addOk(userId, botId, { text: "Other site", site: "other.org", inclusion: "searchable" });
    await addOk(userId, botId, { text: "Not this host", site: "notexample.com", inclusion: "searchable" });
    const found = await botMemoriesForSite(harness.db, { userId, botId, host: "a.docs.example.com" });
    expect(found.map((row) => row.text)).toEqual(["Docs need the beta flag", "Example uses SSO"]);
    expect(await botMemoriesForSite(harness.db, { userId, botId, host: "localhost" })).toEqual([]);
    const stranger = await owner();
    expect(await botMemoriesForSite(harness.db, { ...stranger, host: "example.com" })).toEqual([]);
  });

  test("a deleted bot takes its memories with it", async () => {
    const { userId, botId } = await owner();
    await addOk(userId, botId, { text: "Gone with the bot" });
    await deleteUsersByIds(harness.db, [userId]);
    expect(await harness.db.select().from(botMemories).where(eq(botMemories.botId, botId))).toEqual([]);
  });
});
