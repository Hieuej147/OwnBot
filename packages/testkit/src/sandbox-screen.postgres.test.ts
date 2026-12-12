import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, describe, expect, test } from "vitest";
import { ScreenSessionSchema, TerminalSessionSchema } from "@ownbot/contracts";
import { auditEvents, claimBotComputer, deleteUsersByIds, recordBotComputer, releaseBotComputer } from "@ownbot/db";
import { createSandboxScreenService, sandboxScreenForDb } from "../../../apps/server/src/services/sandbox-screen.ts";
import { verifyScreenToken } from "../../contracts/src/screen-token.node.ts";
import { asUser, createAgentHarness, seededBotId, seedActor } from "./harness.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("sandbox screen sessions on Postgres", () => {
  const users: string[] = [];
  let harness: ReturnType<typeof createAgentHarness> | undefined;

  afterAll(async () => {
    if (!harness) return;
    try {
      await deleteUsersByIds(harness.db, users);
    } finally {
      await harness.close();
    }
  });

  test("migrated audit constraints accept owner takeover, terminal and download events without stored capabilities", async () => {
    const key = "test-screen-key".repeat(3);
    harness = createAgentHarness({
      sandboxScreen: (db) => createSandboxScreenService({
        ...sandboxScreenForDb(db), fetch: async (url) => String(url).includes("/files/download")
          ? new Response(Uint8Array.of(0, 255), { headers: { "content-length": "2" } })
          : Response.json({ instance: "a".repeat(64) }),
      }, { key, supervisorUrl: "http://127.0.0.1:4300", origin: "http://127.0.0.1:4301", deployment: "test" }),
    });
    const { app, db } = harness;
    const userId = await seedActor(db);
    const stranger = await seedActor(db);
    users.push(userId, stranger);
    const botId = await seededBotId(app, userId);
    const post = (actor: string, action: string, takeoverId?: string) =>
      app.request(`/api/bots/${botId}/sandbox/screen/${action}`, {
        method: "POST", headers: { ...asUser(actor), "content-type": "application/json" },
        ...(takeoverId ? { body: JSON.stringify({ takeoverId }) } : {}),
      });
    const status = () => app.request(`/api/bots/${botId}/sandbox/screen/status`, { headers: asUser(userId) });

    expect((await post(stranger, "control")).status).toBe(404);
    expect((await post(userId, "view")).status).toBe(503);
    expect(await (await status()).json()).toEqual({ state: "off" });
    const claimComputer = () => claimBotComputer(db, { botId, userId, owner: randomUUID(), providerKind: "docker", leaseMs: 60_000 });
    const failed = await claimComputer();
    if (typeof failed === "string") throw new Error("Computer claim failed");
    const failedScope = { botId, userId, owner: failed.owner, fence: failed.fence };
    expect(await (await status()).json()).toEqual({ state: "starting" });
    expect(await recordBotComputer(db, { ...failedScope, state: "error", firewallRequired: true })).toBe(true);
    expect(await releaseBotComputer(db, failedScope)).toBe(true);
    expect(await (await status()).json()).toEqual({ state: "firewall_required" });
    const claim = await claimComputer();
    if (typeof claim === "string") throw new Error("Computer claim failed");
    const held = { botId, userId, owner: claim.owner, fence: claim.fence };
    expect(await recordBotComputer(db, { ...held, state: "running", providerRef: "test-container" })).toBe(true);
    expect(await releaseBotComputer(db, held)).toBe(true);
    // The failed start above took the first generation.
    expect(await (await status()).json()).toEqual({ state: "running", generation: 2 });
    expect(ScreenSessionSchema.parse(await (await post(userId, "view")).json()).mode).toBe("view");
    const control = ScreenSessionSchema.parse(await (await post(userId, "control")).json());
    expect(control.mode).toBe("control");
    const released = ScreenSessionSchema.parse(await (await post(userId, "release")).json());
    expect(released.mode).toBe("view");
    const takeoverId = randomUUID();
    expect((await post(stranger, "skip", takeoverId)).status).toBe(404);
    expect((await post(userId, "done", takeoverId)).status).toBe(200);
    expect((await post(userId, "skip", takeoverId)).status).toBe(200);

    const rows = await db.select().from(auditEvents).where(and(
      eq(auditEvents.userId, userId), eq(auditEvents.botId, botId), eq(auditEvents.eventType, "sandbox.screen_mode_changed"),
    ));
    expect(rows).toHaveLength(4);
    for (const [action, mode] of [
      ["sandbox.screen_control", "control"], ["sandbox.screen_release", "view"],
      ["sandbox.takeover_done", "view"], ["sandbox.takeover_skipped", "view"],
    ] as const) {
      expect(rows).toContainEqual(expect.objectContaining({
        action,
        decisionSource: "user_request", carriedOut: true, decidedEventId: null,
        target: { computerGeneration: String(claim.row.generation), screenMode: mode },
      }));
    }
    for (const secret of [key, takeoverId, new URL(control.url).pathname.split("/")[2], new URL(released.url).pathname.split("/")[2]]) {
      expect(JSON.stringify(rows)).not.toContain(secret);
    }

    const ownerPath = `/api/bots/${botId}/sandbox`;
    const terminal = await app.request(`${ownerPath}/terminal`, { method: "POST", headers: asUser(userId) });
    const { url } = TerminalSessionSchema.parse(await terminal.json());
    const token = new URL(url).pathname.split("/")[2]!;
    const capability = verifyScreenToken(key, token);
    if (capability?.purpose !== "terminal") throw new Error("Expected terminal capability");
    const audit = sandboxScreenForDb(db);
    await audit.auditTerminal(capability, "open");
    await audit.auditTerminal(capability, "close");
    const download = await app.request(`${ownerPath}/files/download?path=raw.bin`, { headers: asUser(userId) });
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(Uint8Array.of(0, 255));
    const ownerRows = await db.select().from(auditEvents).where(and(eq(auditEvents.userId, userId), eq(auditEvents.botId, botId)));
    const computerGeneration = String(claim.row.generation);
    for (const [eventType, target] of [
      ["sandbox.terminal_opened", { computerGeneration, terminalSessionId: capability.sessionId }],
      ["sandbox.terminal_closed", { computerGeneration, terminalSessionId: capability.sessionId }],
      ["sandbox.file_downloaded", { computerGeneration, path: "raw.bin" }],
    ] as const) {
      expect(ownerRows).toContainEqual(expect.objectContaining({
        eventType, target, decisionSource: "user_request", carriedOut: true, decidedEventId: null,
      }));
    }
    expect(JSON.stringify(ownerRows)).not.toContain(token);
  });
});
