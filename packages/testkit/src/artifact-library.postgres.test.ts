import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { LocalArtifactStore } from "@ownbot/adapters";
import { ArtifactListSchema, CHAT_UPLOAD_OPERATION_PREFIX, HTML_PAGE_OPERATION_PREFIX } from "@ownbot/contracts";
import { artifacts, createBot, createDb, deleteUsersByIds, type DatabaseHandle } from "@ownbot/db";
import { createArtifactVersion } from "@ownbot/runner/services/artifacts.ts";
import { createApp } from "@ownbot/server";
import { asUser, seedActor } from "./harness.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("file library route", () => {
  let handle: DatabaseHandle;
  let userId: string;
  let otherId: string;
  let botId: string;
  let directory: string;
  let store: LocalArtifactStore;
  let app: ReturnType<typeof createApp>;
  let clock = Date.UTC(2026, 11, 1);

  beforeEach(async () => {
    handle = createDb();
    userId = await seedActor(handle.db);
    otherId = await seedActor(handle.db);
    botId = (await createBot(handle.db, { userId, name: "Writer" })).id;
    directory = await mkdtemp(join(tmpdir(), "ownbot-library-pg-"));
    store = await LocalArtifactStore.open(directory, 0);
    app = createApp({ db: handle.db, artifactStore: store });
  });
  afterEach(async () => {
    try { await deleteUsersByIds(handle.db, [userId, otherId]); }
    finally { await handle.close(); await rm(directory, { recursive: true, force: true }); }
  });

  /** Creates a file version with a later timestamp than the last one, so the order is known. */
  async function create(name: string, operationKey: string, owner = userId, bot = botId) {
    const row = await createArtifactVersion(handle.db, store, {
      userId: owner, botId: bot, channelId: null, name, operationKey,
      bytes: (async function* () { yield Buffer.from(`${name} ${operationKey}\n`); })(),
    });
    clock += 60_000;
    // A chat upload stays pending until a message holds it; these stand for sent ones.
    await handle.db.update(artifacts).set({ createdAt: new Date(clock), pendingChatUpload: false }).where(eq(artifacts.id, row.id));
    return row;
  }
  async function list(query = "", actor = userId) {
    const response = await app.request(`/api/artifacts${query}`, { headers: asUser(actor) });
    return { status: response.status, body: await response.json() };
  }

  test("lists the newest version of each visible file, newest first, with its version count and without chat pages", async () => {
    const otherBot = (await createBot(handle.db, { userId: otherId, name: "Other" })).id;
    await create("secret.md", "foreign", otherId, otherBot);
    await create("report.md", "report-1");
    await create("page.html", `${HTML_PAGE_OPERATION_PREFIX}drawn`);
    const notes = await create("notes.md", "notes");
    const report = await create("report.md", "report-2");
    const { status, body } = await list();
    expect(status).toBe(200);
    const page = ArtifactListSchema.parse(body);
    expect(page.files.map(({ id, versionCount, uploaded }) => ({ id, versionCount, uploaded }))).toEqual([
      { id: report.id, versionCount: 2, uploaded: false }, { id: notes.id, versionCount: 1, uploaded: false },
    ]);
    expect(page.nextCursor).toBeNull();
    expect(ArtifactListSchema.parse((await list("", otherId)).body).files.map(({ name }) => name)).toEqual(["secret.md"]);
  });

  test("pages by cursor and filters by bot and by who made the file", async () => {
    const helper = (await createBot(handle.db, { userId, name: "Helper" })).id;
    const first = await create("a.md", "a");
    const upload = await create("b.md", `${CHAT_UPLOAD_OPERATION_PREFIX}b`);
    const third = await create("c.md", "c", userId, helper);
    const one = ArtifactListSchema.parse((await list("?limit=2")).body);
    expect(one.files.map(({ id }) => id)).toEqual([third.id, upload.id]);
    expect(one.files[1]?.uploaded).toBe(true);
    expect(one.nextCursor).toBe(upload.id);
    const two = ArtifactListSchema.parse((await list(`?limit=2&cursor=${one.nextCursor}`)).body);
    expect(two).toEqual({ files: [expect.objectContaining({ id: first.id })], nextCursor: null });
    expect(ArtifactListSchema.parse((await list("?madeByBots=true")).body).files.map(({ id }) => id)).toEqual([third.id, first.id]);
    expect(ArtifactListSchema.parse((await list(`?botId=${helper}`)).body).files.map(({ id }) => id)).toEqual([third.id]);
  });

  test("a cursor the person cannot see returns nothing, and a malformed query is refused", async () => {
    const otherBot = (await createBot(handle.db, { userId: otherId, name: "Other" })).id;
    const foreign = await create("secret.md", "foreign", otherId, otherBot);
    await create("mine.md", "mine");
    expect((await list(`?cursor=${foreign.id}`)).body).toEqual({ files: [], nextCursor: null });
    for (const query of ["?cursor=nope", "?limit=0", "?limit=101", "?madeByBots=yes", "?extra=1"]) {
      expect((await list(query)).status).toBe(400);
    }
  });
});
