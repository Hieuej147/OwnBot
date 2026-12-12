import { expect, test } from "@playwright/test";
import { RELEASE_CHAT_QUEUE_TURN, RICH_UI_PROMPT, RICH_UI_TEXT, STREAM_RICH_UI_PROMPT } from "./environment.ts";
import { chat, createBot, expectReady, openSeededBot, sendMessage } from "./helpers.ts";

test("renders two Claude visuals across reconnect and reload and hides the tool when Off", async ({ page }) => {
  const bot = await openSeededBot(page);
  const conversation = chat(page);
  const visuals = conversation.getByRole("region", { name: `Visual from ${bot.name}`, exact: true });
  await sendMessage(page, RICH_UI_PROMPT);
  await expect(visuals.getByRole("heading")).toHaveText(["Plan pricing", "Daily signups"]);
  await expect(visuals.locator(".recharts-surface")).toBeVisible();
  await expect(visuals.locator("details")).toHaveJSProperty("open", false);
  await visuals.getByText("Data", { exact: true }).click();
  await expect(visuals.getByRole("table", { name: "Daily signups" })).toBeVisible();
  await expect(visuals.getByRole("table", { name: "Daily signups" })).toHaveAttribute("aria-rowcount", "5001");
  const chartRows = visuals.getByRole("region", { name: "Daily signups" });
  await chartRows.evaluate((region) => { region.scrollTop = region.scrollHeight; });
  await expect(chartRows.getByRole("rowheader", { name: "Day 5000", exact: true })).toBeVisible();
  await expect(conversation.getByRole("button", { name: "Stop generating" })).toBeVisible();

  await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return response.ok() && /^\/api\/threads\/[^/]+\/events$/.test(url.pathname) && url.searchParams.has("runId");
    }),
    page.reload({ waitUntil: "commit" }),
  ]);
  await expect(visuals.getByRole("heading")).toHaveText(["Plan pricing", "Daily signups"]);
  const composer = conversation.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(RELEASE_CHAT_QUEUE_TURN);
  await composer.press("Enter");
  await expect(conversation.getByText(RICH_UI_TEXT, { exact: true })).toBeVisible();
  await expectReady(page);
  await page.reload({ waitUntil: "commit" });
  await expect(visuals.getByRole("heading")).toHaveText(["Plan pricing", "Daily signups"]);

  const desktop = page.viewportSize();
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => visuals.evaluateAll((cards) => cards.map((card) => {
    const bounds = card.getBoundingClientRect();
    return bounds.width > 0 && bounds.right <= window.innerWidth;
  }))).toEqual([true, true]);
  if (desktop) await page.setViewportSize(desktop);

  await conversation.getByRole("button", { name: "Bot settings", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Right panel" });
  await panel.getByRole("button", { name: /^Model & runtime/ }).click();
  const richUi = panel.getByRole("combobox", { name: "Rich UI", exact: true });
  await expect(richUi).toHaveValue("auto");
  await richUi.selectOption("off");
  const saved = page.waitForResponse((response) => response.request().method() === "PATCH" && /\/api\/bots\/[^/]+$/.test(new URL(response.url()).pathname));
  await panel.getByRole("button", { name: "Save changes" }).click();
  expect((await saved).ok()).toBe(true);
  await expect(panel.getByRole("button", { name: "Save changes" })).toBeDisabled();
  await panel.getByRole("button", { name: "Close panel", exact: true }).click();
  await sendMessage(page, RICH_UI_PROMPT);
  await expect(conversation.getByText(RICH_UI_TEXT, { exact: true })).toHaveCount(2);
  await expectReady(page);
  await expect(visuals.getByRole("heading")).toHaveText(["Plan pricing", "Daily signups"]);
});

test("draws a visual while its arguments stream, across reconnect, and hands it over without a gap", async ({ page }) => {
  await page.goto("/");
  const bot = await createBot(page);
  const conversation = chat(page);
  const visuals = conversation.getByRole("region", { name: `Visual from ${bot.name}`, exact: true });
  const headings = visuals.getByRole("heading", { name: "Plan pricing", exact: true });
  const basic = visuals.getByRole("rowheader", { name: "Basic", exact: true });
  const pro = visuals.getByRole("rowheader", { name: "Pro", exact: true });
  await sendMessage(page, STREAM_RICH_UI_PROMPT);
  await expect(basic).toBeVisible();
  await expect(pro).toHaveCount(0);

  await expect(visuals.getByRole("status")).toHaveText("Building visual…");
  const part = visuals.locator("tr[data-row]").first();
  await expect(part).toHaveCSS("animation-name", "visual-part-in");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(part).toHaveCSS("animation-name", "none");
  await page.emulateMedia({ reducedMotion: null });

  // The API asks the worker for the latest preview: it is in no event row.
  await page.reload();
  await expect(basic).toBeVisible();
  await expect(headings).toHaveCount(1);
  await expect(pro).toHaveCount(0);

  await conversation.evaluate((root) => {
    const gaps: string[] = [];
    Object.assign(window, { visualGaps: gaps });
    new MutationObserver(() => {
      const count = [...root.querySelectorAll("h3")].filter((heading) => heading.textContent === "Plan pricing").length;
      if (count !== 1) gaps.push(`${count} headings`);
    }).observe(root, { childList: true, subtree: true });
  });
  const composer = conversation.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(RELEASE_CHAT_QUEUE_TURN);
  await composer.press("Enter");
  await expect(pro).toBeVisible();
  await expect(conversation.getByText(RICH_UI_TEXT, { exact: true })).toBeVisible();
  await expectReady(page);
  expect(await page.evaluate(() => (window as unknown as { visualGaps: string[] }).visualGaps)).toEqual([]);

  await page.reload();
  await expect(pro).toBeVisible();
  await expect(headings).toHaveCount(1);
  await expect(visuals.getByRole("status")).toHaveCount(0);
  await expect(part).toHaveCSS("animation-name", "none");
});
