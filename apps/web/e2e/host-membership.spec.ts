import { createComputerSockets } from "../../server/src/http/user-computer-socket.ts";
import { computerSocketFixture } from "../../server/src/http/user-computer.test-helper.ts";
import { expect, test, type BrowserContext } from "@playwright/test";
import { createBot, createDb, DEV_USER_ID, lockProviderAccount, updateProviderAccount, users } from "../../../packages/db/src/index.ts";
import { asUser, createAgentHarness, signInAs } from "../../../packages/testkit/src/harness.ts";
import { TEST_AUTH_SECRET } from "../../../packages/testkit/src/test-auth-env.ts";
import { createAppAuth } from "../../server/src/index.ts";
import { assertE2eDatabaseUrl } from "./environment.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("an invited member signs in and sees only the granted bot", async ({ browser, baseURL }) => {
  const databaseUrl = process.env.DATABASE_URL;
  assertE2eDatabaseUrl(databaseUrl);
  if (!baseURL) throw new Error("E2E browser origin required");
  const db = createDb(databaseUrl);
  const actor = crypto.randomUUID();
  const email = `member-${actor}@example.test`;
  const computerSockets = createComputerSockets(db.db);
  const auth = createAppAuth(db.db, {
    mode: "providers",
    baseUrl: baseURL,
    trustedOrigins: [baseURL],
    secret: TEST_AUTH_SECRET,
    initialAdminEmails: ["dev@ownbot.local"],
    allowedEmailDomains: [],
    google: { clientId: "e2e-google-client", clientSecret: "e2e-google-secret" },
  });
  const harness = createAgentHarness({ database: db, auth: () => auth, computerSockets });
  const fixture = await computerSocketFixture(db.db, harness.app, computerSockets, auth, baseURL);
  const contexts: BrowserContext[] = [];

  // The isolated E2E fixture stands in for the IdP callback and issues a signed database session.
  async function browserAs(id?: string) {
    const context = await browser.newContext({ baseURL });
    contexts.push(context);
    await context.route(/^https?:\/\/[^/]+\/api\//, async (route) => {
      const request = route.request();
      // route.fulfill needs the whole body, so the change feed cannot stream through this harness.
      // Refuse it instead of leaving a stream open past the test's database; change-events tests cover it.
      if (new URL(request.url()).pathname === "/api/events") return route.abort();
      const response = await harness.app.request(new Request(request.url(), {
        method: request.method(), headers: await request.allHeaders(), body: request.postData(),
      }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
    });
    if (id) {
      await context.addCookies([{
        name: "ownbot.session_token", value: asUser(id).cookie!.slice("ownbot.session_token=".length), url: baseURL, httpOnly: true,
      }]);
    }
    return context.newPage();
  }

  try {
    const visitor = await browserAs();
    await visitor.setViewportSize({ width: 390, height: 844 });
    await visitor.goto("/");
    await expect(visitor.getByRole("heading", { name: "Sign in to OwnBot" })).toBeVisible();
    await expect(visitor.getByRole("button", { name: "Continue with Google" })).toBeInViewport();

    await db.db.insert(users).values({ id: actor, email, emailVerified: true });
    await signInAs(db.db, DEV_USER_ID, "owner");
    await signInAs(db.db, actor, null);
    const suffix = actor.slice(0, 8);
    const shared = await createBot(db.db, { userId: DEV_USER_ID, name: `Granted ${suffix}` });
    const hidden = await createBot(db.db, { userId: DEV_USER_ID, name: `Hidden ${suffix}` });
    const owner = await browserAs(DEV_USER_ID);
    await owner.goto("/admin/people");
    await owner.getByLabel("Email", { exact: true }).fill(email);
    await owner.getByRole("button", { name: "Create invitation" }).click();
    const link = await owner.getByLabel("Invitation link", { exact: false }).inputValue();
    const pendingInvite = owner.getByText(`${email} · member`, { exact: true });
    await expect(pendingInvite).toBeVisible();
    const memberRow = owner.getByRole("list", { name: "People", exact: true }).getByRole("listitem").filter({ hasText: email });
    await expect(memberRow).toBeVisible();
    const memberAccess = memberRow.getByRole("button", { name: "Access and sessions" });
    await expect(memberAccess).toHaveCount(0);

    await visitor.goto(link);
    await expect(visitor.getByRole("heading", { name: "Join this OwnBot host" })).toBeVisible();

    const member = await browserAs(actor);
    await member.goto(link);
    await expect(member.getByRole("heading", { name: "Accept invitation" })).toBeVisible();
    await member.getByRole("button", { name: "Join host" }).click();
    await expect(member.getByRole("navigation", { name: "Bots", exact: true })).toBeVisible();
    await expect(member.getByRole("link", { name: shared.name })).toHaveCount(0);
    await member.goto("/admin/people");
    await expect(member).toHaveURL(new URL("/", baseURL).href);
    await expect(member.getByRole("heading", { name: "People" })).toHaveCount(0);

    // Without the change feed here, the owner's page learns of the acceptance on its next load.
    await owner.reload();
    await expect(owner.getByLabel("Invitation link", { exact: false })).toHaveCount(0);
    await expect(pendingInvite).toHaveCount(0);
    await expect(memberRow.getByText("Member", { exact: true })).toBeVisible();
    await memberAccess.click();
    const access = memberRow.getByRole("combobox", { name: `${shared.name} access`, exact: true });
    await expect(access).toHaveValue("none");
    const [granted] = await Promise.all([
      owner.waitForResponse((response) => response.request().method() === "PUT"
        && new URL(response.url()).pathname === `/api/admin/people/${actor}/access/bots/${shared.id}`),
      access.selectOption("chat"),
    ]);
    expect(granted.status()).toBe(204);
    await expect(access).toHaveValue("chat");

    await member.reload();
    await expect(member.getByRole("navigation", { name: "Bots", exact: true }).getByRole("link", { name: shared.name })).toHaveCount(1);
    await expect(member.getByRole("link", { name: hidden.name })).toHaveCount(0);

    await test.step("The owner controls the Team keys available to members", async () => {
      const section = owner.getByRole("region", { name: "Team keys for members" });
      const names = ["Claude Code", "Codex", "OpenCode", "Gemini (Antigravity)", "GitHub Copilot", "Pi", "Inception", "DeepSeek", "OpenRouter"];
      const ids = ["claude", "codex", "opencode", "antigravity", "copilot", "pi", "inception", "deepseek", "openrouter"];
      const terms = section.getByRole("switch", { name: "Acknowledge provider terms" });
      const toggles = names.map((name) => section.getByRole("switch", { name, exact: true }));
      const catalog = async () => member.evaluate(async () => {
        const response = await fetch("/api/providers");
        if (!response.ok) throw new Error("Could not load member provider catalog");
        return (await response.json()).providers.map(({ id }: { id: string }) => id);
      });
      await expect(section.getByRole("switch", { name: "Cursor", exact: true })).toHaveCount(0);
      for (const toggle of toggles) await expect(toggle).toBeDisabled();
      await terms.click();
      try {
        for (const toggle of toggles) {
          await toggle.click();
          await expect(toggle).toHaveAttribute("aria-checked", "true");
        }
        expect(await catalog()).toEqual([...ids].sort());
        await owner.reload();
        for (const toggle of toggles) {
          await expect(toggle).toHaveAttribute("aria-checked", "true");
          await toggle.click();
          await expect(toggle).toHaveAttribute("aria-checked", "false");
        }
        expect(await catalog()).toEqual([]);
      } finally {
        for (const toggle of toggles) {
          if (await toggle.getAttribute("aria-checked") === "true") {
            await toggle.click();
            await expect(toggle).toHaveAttribute("aria-checked", "false");
          }
        }
      }
    });

    await test.step("A member issues and revokes a personal device key", async () => {
      await member.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      await member.goto("/settings/devices");
      await expect(member.getByRole("heading", { name: "Devices" })).toBeVisible();
      await member.getByLabel("Device name").fill("Test phone");
      await member.getByRole("button", { name: "Create device key" }).click();
      const key = member.getByRole("textbox", { name: "New device key" });
      await expect(key).toBeVisible();
      await member.getByRole("button", { name: "Copy key" }).click();
      await expect(member.getByText("Device key copied.")).toBeVisible();
      expect(await key.evaluate(async (input: HTMLInputElement) => input.value === await navigator.clipboard.readText())).toBe(true);
      await member.getByRole("button", { name: "Done" }).click();
      await expect(key).toHaveCount(0);
      await member.reload();
      await expect(key).toHaveCount(0);
      await member.getByRole("button", { name: "Revoke Test phone" }).click();
      await member.getByRole("alertdialog").getByRole("button", { name: "Revoke device" }).click();
      await expect(member.getByRole("button", { name: "Revoke Test phone" })).toHaveCount(0);
    });

    await test.step("A member configures a private bot with a provider they signed in to", async () => {
      // A real sign-in runs the provider CLI in a computer; record its result directly.
      await db.db.transaction(async (tx) => {
        const account = await lockProviderAccount(tx, { userId: actor, provider: "opencode" }, true);
        await updateProviderAccount(tx, account!, { state: "ready" });
      });
      await member.goto("/settings/workspace-providers");
      await expect(member.getByRole("heading", { name: "Providers" })).toBeVisible();
      await expect(member.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "Skills" })).toBeVisible();
      await expect(member.getByRole("link", { name: "Host providers" })).toHaveCount(0);
      await member.getByRole("link", { name: "Back to app" }).click();
      await member.getByRole("button", { name: "New bot or group" }).click();
      await member.getByRole("menuitem", { name: "New bot", exact: true }).click();
      const form = member.getByRole("dialog", { name: "New bot" });
      const picker = form.getByLabel("Provider", { exact: true });
      // The picker offers only providers this member can run: OpenCode, but not Cursor.
      await expect(picker.locator("option", { hasText: "OpenCode" })).toHaveCount(1);
      await expect(picker.locator("option", { hasText: "Cursor" })).toHaveCount(0);
      const name = `Private ${suffix}`;
      await form.getByLabel("Name", { exact: true }).fill(name);
      await picker.selectOption("opencode");
      await form.getByRole("button", { name: "Create bot" }).click();
      await expect(member.getByRole("navigation", { name: "Bots", exact: true }).getByRole("link", { name })).toBeVisible();
      await owner.goto("/");
      await expect(owner.getByRole("navigation", { name: "Bots", exact: true }).getByRole("link", { name: shared.name })).toBeVisible();
      await expect(owner.getByRole("link", { name })).toHaveCount(0);
      await member.goto("/settings/devices");
    });

    await test.step("A member connects and removes their desktop computer", async () => {
      await member.getByLabel("Device name").fill("Test desktop key");
      await member.getByRole("button", { name: "Create device key" }).click();
      const issued = member.getByRole("textbox", { name: "New device key" });
      const live = await fixture.hello(await issued.inputValue(), { name: "Member computer" });
      if (!("type" in live.result) || live.result.type !== "hello-ack") throw new Error("Computer did not pair");
      await member.getByRole("button", { name: "Done" }).click();
      await member.reload();
      const computer = member.getByRole("list", { name: "Your computers" }).getByRole("listitem").filter({ hasText: "Member computer" });
      await expect(computer.getByText(/Connected/)).toBeVisible();
      await computer.getByRole("button", { name: "Remove Member computer" }).click();
      await member.getByRole("alertdialog").getByRole("button", { name: "Remove computer" }).click();
      await expect(computer).toHaveCount(0);
      expect(await live.closed).toEqual({ closed: 4401 });
    });

    await test.step("A member cancels and then confirms sidebar sign-out", async () => {
      await member.goto("/");
      const account = member.getByRole("button", { name: "Account menu" });
      const signOut = member.getByRole("menuitem", { name: "Sign out" });
      const dialog = member.getByRole("dialog", { name: "Sign out of OwnBot?" });
      await account.click();
      await signOut.click();
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toBeHidden();
      await member.reload();
      await expect(member.getByRole("link", { name: shared.name })).toBeVisible();

      await account.click();
      await signOut.click();
      await dialog.getByRole("button", { name: "Sign out" }).click();
      await expect(member.getByRole("heading", { name: "Sign in to OwnBot" })).toBeVisible();
    });
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
    await fixture.close();
    await harness.close();
  }
});
