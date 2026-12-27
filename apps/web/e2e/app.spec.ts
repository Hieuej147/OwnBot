import { expect, test } from "@playwright/test";
import { chat, createBot, expectReady, sendMessage } from "./helpers.ts";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

// Runs first on the fresh E2E database (one worker, this file sorts first): the user has no bot yet.
test("a new user creates the first bot from a template on the setup page", async ({ page }) => {
  const setup = page.getByRole("region", { name: "Bot setup", exact: true });
  await expect(setup.getByRole("heading", { name: "Create your first bot" })).toBeVisible();
  await setup.getByRole("button", { name: "Start from a template", exact: true }).click();
  await setup.getByRole("button", { name: "Writing Partner", exact: true }).click();
  const preview = setup.getByRole("region", { name: "Template preview", exact: true });
  await expect(preview.getByRole("heading", { name: "Writing Partner" })).toBeVisible();
  await expect(preview.getByText("Writer and editor", { exact: true })).toBeVisible();
  await expect(preview.getByText("weekly-report", { exact: true })).toBeVisible();
  await setup.getByRole("button", { name: "Create bot", exact: true }).click();
  const sidebarLink = page.getByRole("navigation", { name: "Bots", exact: true }).getByRole("link", { name: /Writing Partner/ });
  await expect(sidebarLink).toHaveAttribute("aria-current", "page");
  // The bot greets with one question offering three first tasks; its setup message is never shown.
  const question = chat(page).getByRole("region", { name: /^Question from / });
  await expect(question).toHaveCount(1);
  await expect(question.getByText("First task", { exact: true })).toBeVisible();
  await expect(question.getByText("Hi! What should we start with?", { exact: true })).toBeVisible();
  // Each option's name is its label followed by its one-line description.
  for (const task of ["Draft an email", "Edit a text", "Plan a post"]) await expect(question.getByRole("button", { name: new RegExp(`^${task}`) })).toBeVisible();
  await expect(chat(page).getByText(/This private setup is for your first interaction/)).toHaveCount(0);
  await question.getByRole("button", { name: /^Edit a text/ }).click();
  await expect(chat(page).getByText("Starting on: Edit a text.", { exact: true })).toBeVisible();
  await expectReady(page);
  await chat(page).getByRole("button", { name: "Bot settings", exact: true }).click();
  await page.getByRole("region", { name: "Knows", exact: true }).getByRole("button", { name: /^Skills\b/ }).click();
  const skill = page.getByRole("region", { name: "Skills", exact: true }).getByRole("listitem").filter({ hasText: "weekly-report" });
  await expect(skill.getByText("Pinned at r1")).toBeVisible();
  await expect(skill.getByRole("button", { name: "Disable", exact: true })).toBeVisible();
});

test("dev sign-in lands in the app as the local user", async ({ page }) => {
  await expect(page.getByRole("navigation", { name: "Bots", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Account menu" })).toContainText("dev@ownbot.local");
});

test("the owner reaches personal settings and host administration from the account menu", async ({ page }) => {
  await expect(page.getByRole("navigation", { name: "Bots", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(/\/settings(\/general)?$/);
  await page.getByRole("link", { name: "Approvals", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/approvals$/);
  await page.getByRole("link", { name: "Back to app" }).click();
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Host administration", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/host\/people$/);
});

test("a connector's callback ends on a page, not on JSON", async ({ page }) => {
  await page.goto("/integrations/callback?status=connected");
  await expect(page.getByText("You can close this window.", { exact: true })).toBeVisible();
  await page.goto("/integrations/callback?status=failed");
  await expect(page.getByRole("alert")).toContainText("Could not connect");
  await page.getByRole("link", { name: "Back to Connections", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/connections$/);
});

test("creates a bot and opens its main chat from the sidebar", async ({ page }) => {
  const { name, sidebarLink } = await createBot(page);
  await expect(sidebarLink).toBeVisible();
  // Leave the bot's chat for a page that opens no bot: "/" would open the most recently active bot,
  // which is this one once its greeting lands.
  await page.goto("/groups");
  await expect(sidebarLink).not.toHaveAttribute("aria-current", "page");
  await sidebarLink.click();
  // The bot link opens /b/<bot>, which moves to /c/<main thread> once that thread is known.
  await expect(page).toHaveURL(/\/(?:b|c)\/[^/]+$/);
  await expect(page.getByRole("navigation", { name: `Chats with ${name}` }).getByRole("link", { name: "Main", exact: true }))
    .toHaveAttribute("aria-current", "page");
  await expectReady(page);
});

test("styles the selected model like the provider and effort controls in New bot", async ({ page }) => {
  await page.route("**/api/provider-settings/claude/models", (route) => route.fulfill({ json: { models: [
    { id: "sonnet", name: "Sonnet", isDefault: true, efforts: ["low", "high"] },
  ] } }));
  await page.getByRole("button", { name: "New bot or group" }).click();
  await page.getByRole("menuitem", { name: "New bot", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New bot" });
  const provider = dialog.getByRole("combobox", { name: "Provider", exact: true });
  await provider.selectOption("claude");
  const model = dialog.getByRole("combobox", { name: "Model", exact: true });
  await model.selectOption("sonnet");
  const effort = dialog.getByRole("combobox", { name: "Effort", exact: true });
  for (const property of ["height", "border-radius", "border-color", "background-color", "padding-left", "font-size"]) {
    const value = await provider.evaluate((element, property) => getComputedStyle(element).getPropertyValue(property), property);
    await expect(model).toHaveCSS(property, value);
    await expect(effort).toHaveCSS(property, value);
  }
});

test("opens and closes Agent settings from the right panel", async ({ page }) => {
  const { name } = await createBot(page);
  await chat(page).getByRole("button", { name: "Open panel", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Right panel" });
  for (const label of ["Computer", "Files", "Routines", "Agent settings"]) {
    await expect(panel.getByRole("button", { name: label, exact: true })).toBeVisible();
  }
  await panel.getByRole("button", { name: "Agent settings", exact: true }).click();
  await expect(panel.getByRole("tab", { name: "Agent settings" })).toHaveAttribute("aria-selected", "true");
  await expect(panel.getByRole("heading", { name, exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Close panel", exact: true }).click();
  await expect(panel).toBeHidden();
});

test("wakes a sleeping computer explicitly and stops it from the overlay", async ({ page }) => {
  let state = "suspended";
  const actions: string[] = [];
  await page.route("**/sandbox/screen/*", async (route) => {
    const url = new URL(route.request().url());
    const action = url.pathname.split("/").at(-1)!;
    if (route.request().method() === "POST" && ["wake", "start", "stop"].includes(action)) {
      actions.push(action);
      state = action === "stop" ? "off" : "running";
    }
    if (action === "view") {
      await route.fulfill({ json: {
        mode: "view", expiresAt: new Date(Date.now() + 120_000).toISOString(),
        url: new URL("/screen/test-capability/embed.html", page.url()).href,
      } });
      return;
    }
    await route.fulfill({ json: {
      state, ...(state === "running" ? { generation: 2 } : {}),
      ...(url.searchParams.has("desktop") ? { desktopAttached: false } : {}),
    } });
  });
  await page.route("**/screen/test-capability/embed.html", (route) => route.fulfill({ contentType: "text/html", body: "<p>Fixture</p>" }));
  await createBot(page);
  await chat(page).getByRole("button", { name: "Open panel", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Right panel" });
  await panel.getByRole("button", { name: "Computer", exact: true }).click();
  await expect(panel.getByText("Asleep", { exact: true })).toBeVisible();
  expect(actions).toEqual([]);
  await panel.getByRole("button", { name: "Wake", exact: true }).click();
  await panel.getByRole("button", { name: "Open", exact: true }).click();
  const overlay = page.getByRole("dialog", { name: /computer$/ });
  await overlay.getByRole("button", { name: "Stop computer", exact: true }).click();
  await expect(overlay.getByRole("button", { name: "Start", exact: true })).toBeVisible();
  await overlay.getByRole("button", { name: "Close", exact: true }).click();
  await expect(panel.getByText("Off", { exact: true })).toBeVisible();
  expect(actions).toEqual(["wake", "stop"]);
});

test("opens a new chat tab and switches back to Main", async ({ page }) => {
  const { name } = await createBot(page);
  const tabs = page.getByRole("navigation", { name: `Chats with ${name}` });
  const main = tabs.getByRole("link", { name: "Main", exact: true });
  await expect(main).toHaveAttribute("aria-current", "page");
  await tabs.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(page).toHaveURL(/\/c\/new\?bot=/);
  await expect(tabs.getByRole("button", { name: "Close New chat", exact: true })).toBeVisible();
  await sendMessage(page, "A separate conversation");
  await expect(chat(page).getByText(/You said .*A separate conversation/)).toBeVisible();
  await expect(page).toHaveURL(/\/c\/[\da-f-]+$/);
  const newTab = tabs.getByRole("link", { name: "A separate conversation", exact: true });
  await expect(newTab).toHaveAttribute("aria-current", "page");
  await expectReady(page);
  await main.click();
  await expect(main).toHaveAttribute("aria-current", "page");
  await expect(newTab).toBeVisible();
  await expect(chat(page).getByText(/You said .*A separate conversation/)).toBeHidden();
});
