import { expect, test } from "@playwright/test";
import { HTML_PAGE_SANDBOX } from "@ownbot/client-core";
import { A2uiActionRequestSchema } from "@ownbot/contracts";
import { RELEASE_CHAT_QUEUE_TURN, RICH_UI_PROMPT, RICH_UI_TEXT, STREAM_RICH_UI_PROMPT } from "./environment.ts";
import { chat, expectReady, openSeededBot, sendMessage, updateShownVisual } from "./helpers.ts";
import { CUSTOM_PROMPT, CUSTOM_REPLY_TEXT, DASHBOARD_PROMPT, IMAGE_CARD_PROMPT, IMAGE_CARD_URL, PLAN_NOTE_REPLY, UPDATE_FORM_PROMPT } from "./fixtures/a2ui-blocks.ts";
import { HTML_PAGE_CDN, HTML_PAGE_REPLY, STREAM_HTML_PAGE, STREAM_HTML_PAGE_IMAGE, STREAM_HTML_PAGE_PROMPT } from "./fixtures/html-page.ts";

test("a Custom block's suggested reply stays in the chat composer until sent", async ({ page }) => {
  await page.route(HTML_PAGE_CDN, (route) => route.fulfill({ contentType: "application/javascript", body: "" }));
  const bot = await openSeededBot(page);
  const conversation = chat(page);
  const visual = conversation.getByRole("region", { name: `Visual from ${bot.name}`, exact: true });
  const content = visual.frameLocator('iframe[title="Seat map"]').frameLocator("iframe");
  const composer = conversation.getByRole("textbox", { name: "Message", exact: true });
  await sendMessage(page, CUSTOM_PROMPT);
  await expect(conversation.getByText("The seat map is ready.", { exact: true })).toBeVisible();
  await expectReady(page);
  await content.getByRole("button", { name: "Ask about accessible seats" }).click();
  await expect(composer).toHaveValue(CUSTOM_REPLY_TEXT);
  await expect(composer).toBeFocused();
  await expect(conversation.getByText(CUSTOM_REPLY_TEXT, { exact: true }).and(page.locator(":not(textarea)"))).toHaveCount(0);
  await composer.press("Enter");
  await expect(conversation.getByText(CUSTOM_REPLY_TEXT, { exact: true })).toBeVisible();
});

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
  const bot = await openSeededBot(page);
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

test("streams a sandboxed page across reconnect and hands it over to the final page", async ({ page }) => {
  const bot = await openSeededBot(page);
  const settings = await page.request.patch(`/api/bots/${bot.id}`, {
    headers: { origin: new URL(page.url()).origin }, data: { remoteFilesInPages: false },
  });
  expect(settings.ok()).toBe(true);
  await page.reload();
  let imageRequests = 0;
  await page.route(STREAM_HTML_PAGE_IMAGE, (route) => { imageRequests++; return route.abort(); });

  const conversation = chat(page);
  const outer = conversation.frameLocator(`iframe[inert][title="${STREAM_HTML_PAGE.title}"]`);
  const preview = outer.frameLocator("iframe");
  await sendMessage(page, STREAM_HTML_PAGE_PROMPT);
  await expect(preview.locator("h1")).toHaveText("First section");
  await expect(outer.locator("iframe")).toHaveAttribute("sandbox", "");
  await expect(preview.locator("#bridge")).toHaveText("Waiting for scripts");
  await expect(preview.locator("section")).toHaveCount(0);
  expect(imageRequests).toBe(0);

  await page.reload();
  await expect(preview.locator("h1")).toHaveText("First section");
  await expect(conversation.getByText("Building page…", { exact: true })).toHaveCount(0);
  const composer = conversation.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(RELEASE_CHAT_QUEUE_TURN);
  await composer.press("Enter");
  const final = conversation.getByRole("region", { name: `Page made by ${bot.name}`, exact: true });
  const viewer = final.frameLocator("iframe");
  await expect(viewer.locator("iframe")).toHaveAttribute("sandbox", HTML_PAGE_SANDBOX);
  await expect(viewer.frameLocator("iframe").getByRole("heading", { name: "Second section" })).toBeVisible();
  await expect(viewer.frameLocator("iframe").locator("#bridge")).toHaveText("function");
  await expect(conversation.getByText(HTML_PAGE_REPLY, { exact: true })).toBeVisible();
  await expectReady(page);
  await expect(conversation.locator(`iframe[title="${STREAM_HTML_PAGE.title}"]`)).toHaveCount(1);
  expect(imageRequests).toBe(0);
});

test("keeps a draft and table controls when the bot patches the open visual", async ({ page }) => {
  const bot = await openSeededBot(page);
  await sendMessage(page, UPDATE_FORM_PROMPT);
  const visual = chat(page).getByRole("region", { name: `Visual from ${bot.name}`, exact: true });
  const note = visual.getByRole("textbox", { name: "Note" });
  await expect(note).toBeEnabled();
  await expectReady(page);
  await note.fill("Still deciding");
  const reviewed = visual.getByRole("checkbox", { name: "Reviewed the options" });
  await reviewed.check();
  const tab = visual.getByRole("tab", { name: "Plans" });
  await tab.click();
  await visual.getByText("Plan details", { exact: true }).click();
  const table = visual.getByRole("table", { name: "Plans", exact: true });
  const price = table.getByRole("columnheader", { name: "Price" });
  await price.getByRole("button").click();
  const filter = visual.getByRole("searchbox", { name: "Filter Plans" });
  await filter.fill("Plan");

  await updateShownVisual(page, bot.id, "plans");
  await expect(visual.getByText("Updated plan details", { exact: true })).toBeVisible();
  await expect(visual).toHaveCount(1);
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(visual.locator("details")).toHaveJSProperty("open", true);
  await expect(price).toHaveAttribute("aria-sort", "ascending");
  await expect(filter).toHaveValue("Plan");
  await expect(table.getByRole("rowheader").first()).toHaveText("Plan 2");
  await expect(table.getByRole("rowheader", { name: "Plan 10", exact: true })).toBeVisible();
  await expect(note).toHaveValue("Still deciding");
  await expect(reviewed).toBeChecked();
  await expectReady(page);
  await page.reload();
  await expect(reviewed).toBeChecked();
});

test("submits the edited value with an idempotency key from a reloaded form", async ({ page }) => {
  const bot = await openSeededBot(page);
  await sendMessage(page, UPDATE_FORM_PROMPT);
  await expectReady(page);
  await page.reload();
  const visual = chat(page).getByRole("region", { name: `Visual from ${bot.name}`, exact: true });
  const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
  const chip = visual.getByRole("button", { name: "Compare annual plans" });
  await chip.press("Enter");
  await expect(composer).toHaveValue("Which annual plan fits best?");
  await expectReady(page);
  await composer.fill("Already writing");
  await chip.click();
  await expect(composer).toHaveValue("Already writing");
  await composer.clear();
  await visual.getByRole("textbox", { name: "Note", exact: true }).fill("Annual plan");
  const admission = page.waitForResponse((response) => response.request().method() === "POST" &&
    /\/api\/threads\/[^/]+\/surfaces\/[^/]+\/actions$/.test(new URL(response.url()).pathname));
  await visual.getByRole("button", { name: "Save plan note", exact: true }).click();
  const response = await admission;
  expect(response.status()).toBe(202);
  expect(A2uiActionRequestSchema.parse(response.request().postDataJSON())).toMatchObject({
    componentId: "save", actionId: "save_plan_note", revision: 1, values: { note: "Annual plan" },
  });
  await expect(chat(page).getByText(PLAN_NOTE_REPLY, { exact: true })).toBeVisible();
});

test("a linked photo comes from OwnBot and opens larger", async ({ page }) => {
  const remoteRequests: string[] = [];
  await page.route(IMAGE_CARD_URL, async (route) => {
    remoteRequests.push(route.request().url());
    await route.abort();
  });
  const bot = await openSeededBot(page);
  await sendMessage(page, IMAGE_CARD_PROMPT);
  const visual = chat(page).getByRole("region", { name: `Visual from ${bot.name}`, exact: true });
  const photo = visual.getByRole("img", { name: "View from Fronalpstock", exact: true });
  await expect(photo).toHaveAttribute("src", /^\/api\/artifacts\/[^/]+\/content\?inline=1$/);
  await expect.poll(() => photo.evaluate((element) => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(visual.getByRole("link", { name: "Source (images.example)" })).toHaveAttribute("href", IMAGE_CARD_URL);
  // The dialog is modal and hides the chat from the accessibility tree, so read the source first.
  const source = (await photo.getAttribute("src"))!;
  await visual.getByRole("button", { name: "View larger: View from Fronalpstock", exact: true }).click();
  const large = page.getByRole("dialog").getByRole("img", { name: "View from Fronalpstock", exact: true });
  await expect(large).toHaveAttribute("src", source);
  await expect(large).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(remoteRequests).toEqual([]);
});

test("sorts and exports a dashboard table and collapses layouts within a narrow container", async ({ page }) => {
  await page.setViewportSize({ width: 1680, height: 900 });
  await openSeededBot(page);
  await sendMessage(page, DASHBOARD_PROMPT);
  const visual = chat(page).locator('section[data-width="full"]');
  const grid = visual.locator(".a2ui-grid");
  const table = visual.getByRole("table", { name: "Plans", exact: true });
  const rows = table.getByRole("rowheader");
  await expect(visual.locator(".recharts-bar")).toBeVisible();
  await expect(visual.locator(".recharts-line")).toBeVisible();
  await expect(grid.locator(":scope > div").first()).toHaveCSS("grid-row-start", "span 2");
  await expect(grid.locator(":scope > div").nth(1)).toHaveCSS("grid-column-start", "span 2");
  const row = grid.locator('[class~="@container/a2ui-row"] > div');
  await expect.poll(() => row.evaluate((element) => element.children[0]!.clientWidth / element.children[1]!.clientWidth)).toBeCloseTo(2, 1);

  await table.getByRole("button", { name: "Price" }).press("Enter");
  await expect(rows.first()).toHaveText("Monthly");
  await table.getByRole("button", { name: "Price" }).click();
  await expect(rows.first()).toHaveText("Annual");
  await visual.getByRole("searchbox", { name: "Filter Plans" }).fill("Plan");
  await expect(rows.first()).toHaveText("Plan 6");
  const download = page.waitForEvent("download");
  await visual.getByRole("button", { name: "Download CSV" }).click();
  expect((await download).suggestedFilename()).toBe("Plans.csv");

  await chat(page).getByRole("button", { name: "Bot settings", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Right panel" });
  await expect(panel).toBeVisible();
  await expect.poll(async () => {
    const [bounds, sidebar] = await Promise.all([visual.boundingBox(), panel.boundingBox()]);
    return !!bounds && !!sidebar && bounds.width > 0 && bounds.x + bounds.width <= sidebar.x;
  }).toBe(true);

  await visual.evaluate((element) => { element.style.maxWidth = "300px"; element.style.marginInline = "0"; });
  await expect(row).toHaveCSS("flex-direction", "column");
  await expect.poll(() => grid.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length)).toBe(2);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth === window.innerWidth)).toBe(true);
});
