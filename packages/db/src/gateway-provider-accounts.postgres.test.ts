import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { createDb, type DatabaseHandle } from "./client.ts";
import { revokeUserAccess } from "./repos/auth.ts";
import {
  disconnectGatewayAccount, finishGatewayAccountBlobCleanup, getGatewayProviderAccount,
  listGatewayAccountBlobCleanup, publishGatewayAccountBlob, stageGatewayAccountBlob, withGatewayAccountLease,
  type GatewayAccountAttempt, type GatewayAccountScope,
} from "./repos/gateway-provider-accounts.ts";
import { gatewayAccountBlobCleanup, revokedAccess, users } from "./schema.ts";

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

const emailFor = (userId: string) => `gateway-account-${userId}@example.test`;

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("gateway provider accounts", () => {
  let first: DatabaseHandle;
  let second: DatabaseHandle;
  const deployment = "test-" + randomUUID().slice(0, 8);
  const userIds = new Set<string>();

  beforeAll(() => {
    first = createDb();
    second = createDb();
  });

  afterEach(async () => {
    for (const userId of userIds) {
      await first.db.delete(revokedAccess).where(eq(revokedAccess.email, emailFor(userId)));
      await first.db.delete(users).where(eq(users.id, userId));
    }
    userIds.clear();
    await first.db.delete(gatewayAccountBlobCleanup).where(eq(gatewayAccountBlobCleanup.deployment, deployment));
  });

  afterAll(async () => {
    await Promise.all([first.close(), second.close()]);
  });

  async function person(): Promise<GatewayAccountScope> {
    const userId = randomUUID();
    await first.db.insert(users).values({ id: userId, email: emailFor(userId) });
    userIds.add(userId);
    return { deployment, userId, provider: "codex" };
  }

  const attempt = (kind: GatewayAccountAttempt["kind"], generation: number): GatewayAccountAttempt =>
    ({ id: randomUUID(), kind, generation });

  async function ready(scope: GatewayAccountScope) {
    const initial = attempt("replace", 0);
    await withGatewayAccountLease(first.db, scope, (tx) => stageGatewayAccountBlob(tx, scope, initial));
    await withGatewayAccountLease(first.db, scope, (tx) => publishGatewayAccountBlob(tx, scope, initial));
    return initial.id;
  }

  test("one of two writers wins and a stale generation cannot publish", async () => {
    const scope = await person();
    const winner = attempt("replace", 0);
    const stale = attempt("replace", 0);
    const staged = barrier();
    const finish = barrier();
    const writing = withGatewayAccountLease(first.db, scope, async (tx) => {
      expect(await stageGatewayAccountBlob(tx, scope, winner)).toBe(true);
      staged.release();
      await finish.promise;
      return publishGatewayAccountBlob(tx, scope, winner);
    });
    await Promise.race([staged.promise, writing]);
    const racing = withGatewayAccountLease(second.db, scope, async (tx) => ({
      staged: await stageGatewayAccountBlob(tx, scope, stale),
      published: await publishGatewayAccountBlob(tx, scope, stale),
    }));
    finish.release();

    await expect(writing).resolves.toEqual({ generation: 1, revision: 1 });
    await expect(racing).resolves.toEqual({ staged: false, published: undefined });
    // Even the original attempt ID cannot publish again with its old fence.
    await expect(withGatewayAccountLease(second.db, scope, (tx) => publishGatewayAccountBlob(tx, scope, winner))).resolves.toBeUndefined();
    await expect(getGatewayProviderAccount(first.db, scope)).resolves.toMatchObject({ blobId: winner.id, status: "ready" });
  });

  test("a committed refresh marker blocks another refresh and rotation preserves the revision", async () => {
    const scope = await person();
    const original = await ready(scope);
    const rotating = attempt("refresh", 1);
    const competing = attempt("refresh", 1);
    await expect(withGatewayAccountLease(first.db, scope, (tx) => stageGatewayAccountBlob(tx, scope, rotating))).resolves.toBe(true);
    await expect(getGatewayProviderAccount(second.db, scope)).resolves.toMatchObject({ attemptId: rotating.id, blobId: original });
    await expect(withGatewayAccountLease(second.db, scope, (tx) => stageGatewayAccountBlob(tx, scope, competing))).resolves.toBe(false);
    await expect(withGatewayAccountLease(first.db, scope, (tx) => publishGatewayAccountBlob(tx, scope, rotating)))
      .resolves.toEqual({ generation: 2, revision: 1 });
    await expect(listGatewayAccountBlobCleanup(second.db, deployment, undefined, 10))
      .resolves.toEqual([{ ...scope, blobId: original }]);
  });

  test("a user deletion queues the active blob and leaves staged blobs queued across the cascade", async () => {
    const scope = await person();
    const blobId = await ready(scope);
    const rotating = attempt("refresh", 1);
    await withGatewayAccountLease(first.db, scope, (tx) => stageGatewayAccountBlob(tx, scope, rotating));
    expect(await listGatewayAccountBlobCleanup(first.db, deployment, undefined, 10)).toEqual([]);

    await first.db.delete(users).where(eq(users.id, scope.userId));
    await expect(getGatewayProviderAccount(second.db, scope)).resolves.toBeUndefined();
    const queued = await listGatewayAccountBlobCleanup(second.db, deployment, undefined, 10);
    expect(queued).toHaveLength(2);
    expect(queued).toEqual(expect.arrayContaining([{ ...scope, blobId }, { ...scope, blobId: rotating.id }]));
    for (const blob of queued) {
      await withGatewayAccountLease(second.db, blob, (tx) => finishGatewayAccountBlobCleanup(tx, blob));
      await withGatewayAccountLease(second.db, blob, (tx) => finishGatewayAccountBlobCleanup(tx, blob));
    }
    await expect(listGatewayAccountBlobCleanup(second.db, deployment, undefined, 10)).resolves.toEqual([]);
  });

  test("disconnect and member revocation queue live blobs and fence in-flight attempts", async () => {
    const member = await person();
    const admin = await person();
    const disconnected = await ready(member);
    await expect(withGatewayAccountLease(first.db, member, (tx) => disconnectGatewayAccount(tx, member)))
      .resolves.toEqual({ generation: 2, revision: 2 });
    await expect(withGatewayAccountLease(first.db, member, (tx) => disconnectGatewayAccount(tx, member))).resolves.toBeUndefined();

    const reconnect = attempt("replace", 2);
    await withGatewayAccountLease(first.db, member, (tx) => stageGatewayAccountBlob(tx, member, reconnect));
    await withGatewayAccountLease(first.db, member, (tx) => publishGatewayAccountBlob(tx, member, reconnect));
    const rotating = attempt("refresh", 3);
    await withGatewayAccountLease(first.db, member, (tx) => stageGatewayAccountBlob(tx, member, rotating));

    await expect(revokeUserAccess(first.db, { userId: member.userId, revokedBy: admin.userId })).resolves.toBe(true);
    await expect(getGatewayProviderAccount(second.db, member))
      .resolves.toMatchObject({ status: "needs_reconnect", revision: 4, blobId: null, attemptId: null });
    const queued = await listGatewayAccountBlobCleanup(second.db, deployment, undefined, 10);
    expect(queued.map((blob) => blob.blobId).sort()).toEqual([disconnected, reconnect.id, rotating.id].sort());
    await expect(withGatewayAccountLease(second.db, member, (tx) => publishGatewayAccountBlob(tx, member, rotating))).resolves.toBeUndefined();
  });

  test("a different user or deployment cannot read the account row", async () => {
    const owner = await person();
    const outsider = await person();
    const blobId = await ready(owner);
    await expect(getGatewayProviderAccount(first.db, owner)).resolves.toMatchObject({ blobId });
    await expect(getGatewayProviderAccount(first.db, outsider)).resolves.toBeUndefined();
    await expect(getGatewayProviderAccount(first.db, { ...owner, deployment: "another" })).resolves.toBeUndefined();
  });
});
