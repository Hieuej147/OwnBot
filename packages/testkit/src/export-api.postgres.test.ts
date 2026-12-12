import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { deleteUsersByIds } from "@ownbot/db";
import {
  type AgentHarness,
  createAgentHarness,
  postRun,
  runBody,
  seedActor,
  asUser,
} from "@ownbot/testkit";

const enabled = process.env.VERIFY_DATABASE === "1";

interface ExportJson {
  format: string;
  version: number;
  exportedAt: string;
  bot: { id: string; name: string };
  thread: { id: string; title: string | null; createdAt: string; archivedAt: string | null };
  messages: Array<{ id: string; role: string; text: string; createdAt: string }>;
}

describe.skipIf(!enabled)("GET /api/threads/:id/export", () => {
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

  async function makeActor(): Promise<string> {
    const id = await seedActor(harness.db);
    actors.push(id);
    return id;
  }

  function api(userId: string, method: string, path: string, body?: unknown): Promise<Response> {
    return Promise.resolve(
      harness.app.request(path, {
        method,
        headers: { "content-type": "application/json", ...asUser(userId) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  }

  /** A titled thread on a new bot; each text is sent as a user message and echoed back. */
  async function conversation(userId: string, botName: string, title: string, texts: string[]) {
    const created = await api(userId, "POST", "/api/bots", { name: botName });
    const botId = ((await created.json()) as { bot: { id: string } }).bot.id;
    const thread = await api(userId, "POST", `/api/bots/${botId}/threads`, { title });
    const threadId = ((await thread.json()) as { thread: { id: string } }).thread.id;
    for (const text of texts) {
      const run = await postRun(harness.app, {
        userId,
        botId,
        body: runBody({
          threadId,
          messages: [{ id: crypto.randomUUID(), role: "user", content: text }],
        }),
      });
      expect(run.status).toBe(200);
      await run.text();
    }
    return { botId, threadId };
  }

  function exportThread(userId: string, threadId: string, query: string): Promise<Response> {
    return api(userId, "GET", `/api/threads/${threadId}/export${query}`);
  }

  test("JSON: a download with bot name, title and every message in display order", async () => {
    const userId = await makeActor();
    const { botId, threadId } = await conversation(userId, "Trợ lý", "Thời tiết Hà Nội", [
      "Hôm nay trời thế nào?",
      "Còn ngày mai?",
    ]);

    const response = await exportThread(userId, threadId, "?format=json");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("content-disposition")).toBe(
      `attachment; filename="thoi-tiet-ha-noi-${threadId.slice(0, 8)}.json"`,
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");

    const body = (await response.json()) as ExportJson;
    expect(body).toMatchObject({
      format: "ownbot.thread-export",
      version: 1,
      bot: { id: botId, name: "Trợ lý" },
      thread: { id: threadId, title: "Thời tiết Hà Nội", archivedAt: null },
    });
    expect(body.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "Hôm nay trời thế nào?"],
      ["assistant", "Echo: Hôm nay trời thế nào?"],
      ["user", "Còn ngày mai?"],
      ["assistant", "Echo: Còn ngày mai?"],
    ]);
    const times = body.messages.map((message) => Date.parse(message.createdAt));
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  test("Markdown: content with Markdown and backticks stays inside its own fence", async () => {
    const userId = await makeActor();
    const tricky = "```js\nalert(1)\n```\n# not a heading\n````";
    const { threadId } = await conversation(userId, "Bot", "Code", [tricky]);

    const response = await exportThread(userId, threadId, "?format=md");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(response.headers.get("content-disposition")).toBe(
      `attachment; filename="code-${threadId.slice(0, 8)}.md"`,
    );
    const markdown = await response.text();
    expect(markdown.startsWith("# Code\n\n- Bot: Bot\n")).toBe(true);
    // The longest backtick run in the message is 4, so its fence is 5.
    expect(markdown).toContain(`## User · `);
    expect(markdown).toContain(`\`\`\`\`\`\n${tricky}\n\`\`\`\`\``);
    expect(markdown).toContain(`\`\`\`\`\`\nEcho: ${tricky}\n\`\`\`\`\``);
    expect(
      markdown.split("\n").filter((line) => /^## (User|Assistant) · /.test(line)),
    ).toHaveLength(2);
  });

  test("an archived thread is exportable", async () => {
    const userId = await makeActor();
    const { threadId } = await conversation(userId, "Bot", "Old", ["remember"]);
    expect((await api(userId, "DELETE", `/api/threads/${threadId}`)).status).toBe(204);

    const response = await exportThread(userId, threadId, "?format=json");

    expect(response.status).toBe(200);
    const body = (await response.json()) as ExportJson;
    expect(body.thread.archivedAt).toEqual(expect.any(String));
    expect(body.messages).toHaveLength(2);
  });

  test("another user's thread, unknown ids and non-uuids are 404", async () => {
    const alice = await makeActor();
    const bob = await makeActor();
    const { threadId } = await conversation(alice, "Bot", "Private", ["secret"]);

    for (const [userId, id] of [
      [bob, threadId],
      [alice, crypto.randomUUID()],
      [alice, "not-a-uuid"],
    ] as const) {
      for (const format of ["json", "md"]) {
        const response = await exportThread(userId, id, `?format=${format}`);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "not_found" });
      }
    }
  });

  test("format must be exactly one of json or md", async () => {
    const userId = await makeActor();
    const { threadId } = await conversation(userId, "Bot", "T", []);

    for (const query of ["", "?format=", "?format=pdf", "?format=JSON", "?format=json&format=md"]) {
      const response = await exportThread(userId, threadId, query);
      expect(response.status, query).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_format" });
    }
    // An empty thread still exports, with its header.
    const empty = await exportThread(userId, threadId, "?format=md");
    expect(empty.status).toBe(200);
    expect(await empty.text()).toContain("- Messages: 0\n");
  });
});
