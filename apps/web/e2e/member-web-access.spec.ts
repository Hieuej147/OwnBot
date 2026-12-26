import { expect, test, type BrowserContext } from "@playwright/test";
import { createBot } from "../../../packages/db/src/index.ts";
import { createScratchDatabase, migrateScratchDatabase } from "../../../packages/db/src/migration-test-db.ts";
import { asUser, createAgentHarness, seedActor, signInAs } from "../../../packages/testkit/src/harness.ts";
import { TEST_AUTH_SECRET } from "../../../packages/testkit/src/test-auth-env.ts";
import { createAppAuth } from "../../server/src/index.ts";
import { assertE2eDatabaseUrl } from "./environment.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("the owner grants Web access and the member toggles it in their bot settings", async ({ browser, baseURL }) => {
  const databaseUrl = process.env.DATABASE_URL;
  assertE2eDatabaseUrl(databaseUrl);
  if (!baseURL) throw new Error("E2E browser origin required");
  const scratch = await createScratchDatabase(databaseUrl);
  const { db } = scratch.handle;
  const harness = createAgentHarness({
    database: scratch.handle,
    sandboxEgress: { available: true, ceiling: new Set() },
    auth: () => createAppAuth(db, {
      mode: "providers", baseUrl: baseURL, trustedOrigins: [baseURL], secret: TEST_AUTH_SECRET,
      initialAdminEmails: [], allowedEmailDomains: [], google: { clientId: "e2e-google-client", clientSecret: "e2e-google-secret" },
    }),
  });
  const contexts: BrowserContext[] = [];
  async function browserAs(id: string) {
    const context = await browser.newContext({ baseURL });
    contexts.push(context);
    await context.addCookies([{
      name: "ownbot.session_token", value: asUser(id).cookie!.slice("ownbot.session_token=".length), url: baseURL, httpOnly: true,
    }]);
    await context.route(/^https?:\/\/[^/]+\/api\//, async (route) => {
      const request = route.request();
      const response = await harness.app.request(new Request(request.url(), {
        method: request.method(), headers: await request.allHeaders(), body: request.postData(),
      }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
    });
    return context.newPage();
  }

  try {
    await migrateScratchDatabase(scratch);
    const ownerId = await seedActor(db);
    await signInAs(db, ownerId, "owner");
    const memberId = await seedActor(db);
    const bot = await createBot(db, { userId: memberId, name: "Member Web fixture", provider: "claude" });
    const owner = await browserAs(ownerId);
    const member = await browserAs(memberId);
    const settings = `/bots/${bot.id}/sandbox`;
    await member.goto(settings);
    await expect(member.getByRole("heading", { name: "Network" })).toBeVisible();
    const webAccess = member.getByRole("switch", { name: "Web access", exact: true });
    await expect(webAccess).toHaveCount(0);

    await owner.goto("/admin/people");
    const row = owner.getByRole("list", { name: "People", exact: true }).getByRole("listitem").filter({ hasText: memberId });
    await row.getByRole("button", { name: "Access and sessions" }).click();
    const grant = row.getByRole("switch", { name: "Members may turn on Web access" });
    await grant.click();
    await expect(grant).toBeChecked();

    await member.reload();
    await expect(webAccess).toBeVisible();
    await expect(webAccess).not.toBeChecked();
    await webAccess.click();
    await expect(webAccess).toBeChecked();
    await member.reload();
    await expect(webAccess).toBeChecked();
    await webAccess.click();
    await expect(webAccess).not.toBeChecked();
    await webAccess.click();
    await expect(webAccess).toBeChecked();

    await owner.getByRole("button", { name: "Revoke for all members" }).click();
    await expect(grant).not.toBeChecked();
    await member.reload();
    await expect(member.getByRole("heading", { name: "Network" })).toBeVisible();
    await expect(webAccess).toHaveCount(0);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
    await harness.close();
    await scratch.drop();
  }
});
