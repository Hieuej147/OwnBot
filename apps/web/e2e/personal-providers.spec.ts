import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { createDb, users } from "../../../packages/db/src/index.ts";
import { fakePersonalProviderLogin } from "../../../packages/testkit/src/fixtures/personal-provider-login.ts";
import { asUser, createAgentHarness, signInAs } from "../../../packages/testkit/src/harness.ts";
import { TEST_AUTH_SECRET } from "../../../packages/testkit/src/test-auth-env.ts";
import { createAppAuth } from "../../server/src/index.ts";
import { assertE2eDatabaseUrl } from "./environment.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

for (const [provider, name] of [
  ["claude", "Claude Code"], ["opencode", "OpenCode"], ["pi", "Pi"],
] as const) {
  test(`members can connect and disconnect their own ${name} account or cancel sign-in`, async ({ browser, baseURL }) => {
    const databaseUrl = process.env.DATABASE_URL;
    assertE2eDatabaseUrl(databaseUrl);
    if (!baseURL) throw new Error("E2E browser origin required");
    const db = createDb(databaseUrl);
    const auth = createAppAuth(db.db, {
      mode: "providers", baseUrl: baseURL, trustedOrigins: [baseURL], secret: TEST_AUTH_SECRET,
      initialAdminEmails: ["dev@ownbot.local"], allowedEmailDomains: [],
      google: { clientId: "e2e-google-client", clientSecret: "e2e-google-secret" },
    });
    const fake = fakePersonalProviderLogin([provider]);
    const harness = createAgentHarness({ database: db, auth: () => auth, personalProviderExecutor: fake });
    const contexts: BrowserContext[] = [];
    async function memberPage() {
      const id = crypto.randomUUID();
      await db.db.insert(users).values({ id, email: `member-${id}@example.test`, emailVerified: true });
      await signInAs(db.db, id);
      const context = await browser.newContext({ baseURL });
      contexts.push(context);
      await context.addCookies([{
        name: "ownbot.session_token", value: asUser(id).cookie!.slice("ownbot.session_token=".length), url: baseURL, httpOnly: true,
      }]);
      await context.route(/^https?:\/\/[^/]+\/api\//, async (route) => {
        const req = route.request();
        const response = await harness.app.request(new Request(req.url(), {
          method: req.method(), headers: await req.allHeaders(), body: req.postData(),
        }));
        await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
      });
      const page = await context.newPage();
      await page.goto("/settings/workspace-providers");
      return page;
    }

    const prompt = (page: Page) => provider === "pi"
      ? page.getByLabel("Pi API key")
      : page.getByRole("link", { name: `Open ${name} sign-in` });

    async function finish(page: Page) {
      if (provider === "opencode") {
        await expect(page.getByText("EXAM-PLE1")).toBeVisible();
        fake.approveInBrowser(provider);
      } else if (provider === "pi") {
        await page.getByLabel("Pi API key").fill("OPENAI_API_KEY=example-key");
        await page.getByRole("button", { name: "Save key" }).click();
      } else {
        await page.getByLabel("Claude Code sign-in code").fill("example-answer");
        await page.getByRole("button", { name: "Submit code" }).click();
      }
    }

    try {
      const [a, b] = await Promise.all([memberPage(), memberPage()]);
      await a.getByRole("button", { name: "Connect account" }).click();
      await expect(prompt(a)).toBeVisible();
      await expect(prompt(b)).toHaveCount(0);
      await b.getByRole("button", { name: "Connect account" }).click();
      await b.getByRole("button", { name: "Cancel sign-in" }).click();
      await expect(b.getByRole("button", { name: "Connect account" })).toBeVisible();
      await finish(a);
      await expect(a.getByRole("button", { name: "Disconnect" })).toBeVisible();
      await expect(b.getByRole("button", { name: "Disconnect" })).toHaveCount(0);
      await b.getByRole("button", { name: "Connect account" }).click();
      await finish(b);
      await expect(b.getByRole("button", { name: "Disconnect" })).toBeVisible();
      await a.getByRole("button", { name: "Disconnect" }).click();
      await expect(a.getByRole("button", { name: "Connect account" })).toBeVisible();
      await b.reload();
      await b.getByRole("button", { name: "Disconnect" }).click();
      await expect(b.getByRole("button", { name: "Connect account" })).toBeVisible();
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await harness.close();
      await db.close();
    }
  });
}
