import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SecretStore } from "@ownbot/adapter-kit";
import { createMessagingSurface, createSecretStore, parseMessagingSettings } from "@ownbot/adapters";
import { MessagingIntegrationListSchema } from "@ownbot/contracts";
import { jobOutbox, messagingDeliveries, messagingInbound, queueMessagingOutcome, revokeUserAccess } from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { createMessagingDeliveryService } from "@ownbot/runner/services/messaging-delivery.ts";
import { createDbSecretRecords } from "@ownbot/runner/services/secrets.ts";
import { createApp } from "@ownbot/server";
import { asUser, seedActor } from "./harness.ts";
import { createMessagingEmulator, slackCredential, slackRequest } from "./messaging-emulator.ts";
import { seedBot } from "@ownbot/db/test-seed";

function barrier() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

// Characterization only: SS25 must change these expectations after semantics are approved.
describe.skipIf(process.env.VERIFY_DATABASE !== "1")("SS24 delivery effects across removal", () => {
  let scratch: ScratchDatabase;
  let emulator: Awaited<ReturnType<typeof createMessagingEmulator>>;
  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
    emulator = await createMessagingEmulator();
  });
  afterAll(async () => { await emulator?.close(); await scratch?.drop(); });

  test("removal during credential preparation prevents delivery to the provider", async () => {
    const db = scratch.handle.db;
    const member = await seedActor(db);
    const admin = await seedActor(db);
    const bot = await seedBot(db, { userId: member });
    const secrets = createSecretStore({ records: createDbSecretRecords(db), encryptionKey: "offline-only-passphrase-at-least-32-characters" });
    const surface = createMessagingSurface(parseMessagingSettings(emulator.settings));
    const app = createApp({ db, secrets, messagingSurface: surface });
    const headers = { ...asUser(member), "content-type": "application/json" };
    const base = `/api/bots/${bot.id}/messaging`;
    const configured = await app.request(`${base}/integrations/slack/setup`, { method: "POST", headers, body: JSON.stringify(slackCredential) });
    expect(configured.status).toBe(200);
    const integration = MessagingIntegrationListSchema.parse(await configured.json()).integrations.find((row) => row.provider === "slack")!;
    expect((await app.request(`${base}/bindings`, {
      method: "POST", headers,
      body: JSON.stringify({ provider: "slack", workspaceId: "T1", channelId: "C1", senderId: "U1", replyEnabled: true }),
    })).status).toBe(201);
    expect((await app.request(`/api/messaging/slack/${integration.id}`, slackRequest({ ts: "400.1" }), {
      incoming: { socket: { remoteAddress: "2001:db8::24" } },
    })).status).toBe(200);
    const [inbound] = await db.select().from(messagingInbound).where(eq(messagingInbound.userId, member));
    await queueMessagingOutcome(db, {
      scope: { userId: member, threadId: inbound!.threadId, runId: inbound!.runId },
      inboundId: inbound!.id, outcome: "completed", text: "Characterization after removal",
    });
    const [delivery] = await db.select().from(messagingDeliveries).where(and(eq(messagingDeliveries.userId, member), eq(messagingDeliveries.inboundId, inbound!.id)));
    const [job] = await db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, member), eq(jobOutbox.key, `${member}:messaging.deliver:${delivery!.id}`)));
    const entered = barrier();
    const release = barrier();
    const gatedSecrets: SecretStore = {
      ...secrets,
      async load(scope) { entered.open(); await release.promise; return secrets.load(scope); },
    };
    const service = createMessagingDeliveryService({ db, secrets: gatedSecrets, surface });
    const before = emulator.requests.length;
    const pending = service.deliver({ userId: member, deliveryId: delivery!.id }, { userId: member, key: job!.key, revision: job!.revision });
    try {
      await entered.promise;
      const [claimed] = await db.select().from(messagingDeliveries).where(and(eq(messagingDeliveries.userId, member), eq(messagingDeliveries.id, delivery!.id)));
      expect(claimed).toMatchObject({ status: "sending", attempts: 1 });
      expect(emulator.requests).toHaveLength(before);
      expect(await revokeUserAccess(db, { userId: member, revokedBy: admin })).toBe(true);
      expect((await app.request(`${base}/bindings`, { headers })).status).toBe(401);
      release.open();
      await pending;
      const [sent] = await db.select().from(messagingDeliveries).where(and(eq(messagingDeliveries.userId, member), eq(messagingDeliveries.id, delivery!.id)));
      expect(sent).toMatchObject({ status: "cancelled", attempts: 1 });
      expect(emulator.requests).toHaveLength(before);
    } finally {
      release.open();
      await pending;
      service.stop();
    }
  });
});
