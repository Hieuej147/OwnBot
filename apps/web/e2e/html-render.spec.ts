import { expect, test } from "@playwright/test";
import { HTML_PAGE_SANDBOX } from "@ownbot/client-core";
import { RELEASE_CHAT_QUEUE_TURN } from "./environment.ts";
import { HTML_PAGE, HTML_PAGE_CDN, HTML_PAGE_PROMPT, HTML_PAGE_REPLY, HTML_REPLY_PROMPT, HTML_REPLY_TEXT, UPDATED_HTML_REPLY } from "./fixtures/html-page.ts";
import { CUSTOM_ACTION_REPLY, CUSTOM_PROMPT } from "./fixtures/a2ui-blocks.ts";
import { chat, expectReady, openSeededBot, sendMessage, updateShownVisual } from "./helpers.ts";

test("themes a page in place, offers an editable reply, and replaces the original page", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  const bot = await openSeededBot(page);
  const conversation = chat(page);
  const card = conversation.getByRole("region", { name: `Page made by ${bot.name}`, exact: true });
  const content = card.frameLocator("iframe").frameLocator("iframe");
  const composer = conversation.getByRole("textbox", { name: "Message", exact: true });
  const suggest = content.getByRole("button", { name: "Suggest a reply", exact: true });
  await sendMessage(page, HTML_REPLY_PROMPT);
  await expect(conversation.getByText(HTML_PAGE_REPLY, { exact: true })).toBeVisible();
  await expectReady(page);
  await expect(content.locator("html")).toHaveCSS("color-scheme", "light");
  await expect(suggest).toHaveCSS("color", "rgb(0, 128, 0)");
  await suggest.evaluate((element) => { element.setAttribute("data-initial", "true"); });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(content.locator("html")).toHaveCSS("color-scheme", "dark");
  await expect(suggest).toHaveAttribute("data-initial", "true");
  await content.getByRole("button", { name: "Suggest a long reply" }).click();
  await expect(content.locator("#posted")).toHaveText("false");
  await expect(composer).toHaveValue("");
  await suggest.press("Enter");
  await expect(composer).toHaveValue(HTML_REPLY_TEXT);
  await expect(composer).toBeFocused();
  await expect(conversation.getByText(HTML_REPLY_TEXT, { exact: true }).and(page.locator(":not(textarea)"))).toHaveCount(0);

  await updateShownVisual(page, bot.id, "page");
  await expect(content.getByRole("heading", { name: "Updated reply page" })).toBeVisible();
  await expect(card).toHaveCount(1);
  await expectReady(page);
  await page.reload({ waitUntil: "commit" });
  await card.scrollIntoViewIfNeeded();
  await expect(content.getByRole("heading", { name: "Updated reply page" })).toBeVisible();
  await expectReady(page);
  await suggest.click();
  await expect(composer).toHaveValue(UPDATED_HTML_REPLY);
  await expect(card).toHaveCount(1);
});

test("contains bot pages and keeps them across reconnect, reload and clear context", async ({ page }, testInfo) => {
  await page.route(HTML_PAGE_CDN, (route) => route.fulfill({
    contentType: "application/javascript", body: "document.querySelector('#cdn').textContent = 'CDN loaded';",
  }));
  await page.context().route("https://guide.example.test/**", (route) => route.fulfill({
    contentType: "text/html", body: "<h1>Guide</h1>",
  }));
  const requests: string[] = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));
  const bot = await openSeededBot(page);
  const conversation = chat(page);
  const card = conversation.getByRole("region", { name: `Page made by ${bot.name}`, exact: true });
  const outer = card.locator("iframe");
  const content = card.frameLocator("iframe").frameLocator("iframe");
  await sendMessage(page, HTML_PAGE_PROMPT);
  // The caption repeats the title, so check the frame itself.
  await expect(outer).toBeVisible();
  await expect(outer).toHaveAttribute("title", HTML_PAGE.title);
  await expect(card.getByRole("heading")).toHaveCount(0);
  await expect(outer).toHaveAttribute("sandbox", HTML_PAGE_SANDBOX);
  await expect(outer).toHaveAttribute("referrerpolicy", "no-referrer");
  await expect(content.locator("#checks")).toHaveText("parent blocked, storage blocked, cookies blocked, fetch blocked");
  await expect(content.locator("#cdn")).toHaveText("CDN loaded");
  const fitsColumn = () => card.evaluate((element) => element.getBoundingClientRect().width
    === Math.min(672, element.closest("[class~='group/message']")!.getBoundingClientRect().width));
  await expect.poll(fitsColumn).toBe(true);
  expect(requests.some((path) => path.includes("/api/page-fixture"))).toBe(false);
  expect(page.context().pages()).toHaveLength(1);

  await content.getByRole("button", { name: "Report height" }).click();
  await expect.poll(() => outer.evaluate((frame) => frame.getBoundingClientRect().height)).toBe(2000);
  await page.evaluate(() => {
    const other = document.createElement("iframe");
    other.sandbox.add("allow-scripts");
    other.srcdoc = '<script>parent.postMessage({type:"height",height:80},"*"); parent.postMessage({type:"link",url:"https://forged.test/"},"*"); parent.postMessage("sibling-sent","*")</script>';
    return new Promise<void>((resolve) => {
      window.addEventListener("message", function sent(event) {
        if (event.source !== other.contentWindow || event.data !== "sibling-sent") return;
        window.removeEventListener("message", sent);
        other.remove();
        resolve();
      });
      document.body.append(other);
    });
  });
  await expect.poll(() => outer.evaluate((frame) => frame.getBoundingClientRect().height)).toBe(2000);
  expect(page.context().pages()).toHaveLength(1);
  for (const [name, path] of [["Read the guide", "help"], ["View examples", "examples"]]) {
    const [tab] = await Promise.all([page.context().waitForEvent("page"), content.getByRole("link", { name }).click()]);
    await expect(tab).toHaveURL(`https://guide.example.test/${path}`);
    expect(await tab.evaluate(() => ({ opener: window.opener, referrer: document.referrer }))).toEqual({ opener: null, referrer: "" });
    await tab.close();
  }

  await page.evaluate(() => {
    let previous = performance.now();
    let max = 0;
    const interval = window.setInterval(() => {
      const now = performance.now();
      max = Math.max(max, now - previous);
      previous = now;
    }, 20);
    Object.assign(window, { loopGap: () => { window.clearInterval(interval); return max; } });
  });
  await content.getByRole("button", { name: "Run a bounded loop" }).click();
  await expect(content.getByRole("button", { name: "Loop finished" })).toBeVisible();
  const gap = await page.evaluate(() => (window as unknown as { loopGap: () => number }).loopGap());
  testInfo.annotations.push({ type: "main-thread gap", description: `${Math.round(gap)} ms while the frame spun for 700 ms` });

  await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return response.ok() && /^\/api\/threads\/[^/]+\/events$/.test(url.pathname) && url.searchParams.has("runId");
    }),
    page.reload({ waitUntil: "commit" }),
  ]);
  await expect(card).toHaveCount(1);
  const composer = conversation.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(RELEASE_CHAT_QUEUE_TURN);
  await composer.press("Enter");
  const answer = conversation.getByText(HTML_PAGE_REPLY, { exact: true });
  await expect(answer).toBeVisible();
  // The end of the run replaces the live message with the stored one, so each attempt finds the answer again.
  await expect.poll(async () => card.evaluate((element, following) => Boolean(element.compareDocumentPosition(following!) & Node.DOCUMENT_POSITION_FOLLOWING),
    await answer.elementHandle())).toBe(true);
  await expectReady(page);
  await conversation.getByRole("button", { name: "Bot settings", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Right panel" });
  await panel.getByRole("button", { name: /^Model & runtime/ }).click();
  const remoteFiles = panel.getByRole("checkbox", { name: "Remote files in pages" });
  await expect(remoteFiles).toBeChecked();
  await remoteFiles.uncheck();
  await panel.getByRole("combobox", { name: "Rich UI", exact: true }).selectOption("off");
  const saved = page.waitForResponse((response) => response.request().method() === "PATCH" && /\/api\/bots\/[^/]+$/.test(new URL(response.url()).pathname));
  const save = panel.getByRole("button", { name: "Save changes" });
  await save.click();
  expect((await saved).ok()).toBe(true);
  await expect(save).toBeDisabled();
  await panel.getByRole("button", { name: "Close panel", exact: true }).click();

  await page.reload({ waitUntil: "commit" });
  // Stored pages mount their iframes when the card is near the viewport.
  await card.scrollIntoViewIfNeeded();
  await expect(content.locator("#checks")).toContainText("fetch blocked");
  await expect(content.locator("#cdn")).toHaveText("CDN absent");
  await expect(card).toHaveCount(1);
  const desktop = page.viewportSize();
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(content.locator("html")).toHaveCSS("color-scheme", "dark");
  const bounds = await card.boundingBox();
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  await card.getByRole("button", { name: "Full screen", exact: true }).click();
  await card.getByRole("button", { name: "Exit full screen", exact: true }).click();
  if (desktop) await page.setViewportSize(desktop);

  await sendMessage(page, HTML_PAGE_PROMPT);
  await expect(answer).toHaveCount(2);
  await expectReady(page);
  await expect(card).toHaveCount(1);

  await conversation.getByRole("button", { name: "Clear context", exact: true }).click();
  await page.getByRole("alertdialog", { name: "Clear context?" }).getByRole("button", { name: "Clear context", exact: true }).click();
  await expect(card).toHaveCount(0);
  await conversation.getByRole("button", { name: "Show earlier messages" }).click();
  await expect(card).toHaveCount(1);
});

test("isolates a Custom block as a page and submits its value only through a catalog Button", async ({ page }) => {
  await page.route(HTML_PAGE_CDN, (route) => route.fulfill({
    contentType: "application/javascript", body: "document.querySelector('#cdn').textContent = 'CDN loaded';",
  }));
  const bot = await openSeededBot(page);
  const conversation = chat(page);
  await sendMessage(page, CUSTOM_PROMPT);
  await expectReady(page);
  const visual = conversation.getByRole("region", { name: `Visual from ${bot.name}`, exact: true });
  await expect(visual.locator('iframe[title="Seat map"]')).toHaveAttribute("sandbox", HTML_PAGE_SANDBOX);
  const content = visual.frameLocator('iframe[title="Seat map"]').frameLocator("iframe");
  await expect(content.locator("#checks")).toHaveText("parent blocked, storage blocked, cookies blocked, fetch blocked");
  await expect(content.locator("#cdn")).toHaveText("CDN loaded");
  await content.getByRole("button", { name: "Choose A1" }).click();
  await expect(content.locator("#selection")).toHaveText("Selected A1");
  await content.locator("#selection").evaluate((element) => { element.setAttribute("data-selected-before-update", "true"); });
  await updateShownVisual(page, bot.id, "seat map");
  await expect(content.getByRole("button", { name: "Choose A2" })).toBeEnabled();
  await expect(content.locator("#selection")).toHaveText("Selected A1");
  await expect(content.locator("#selection")).toHaveAttribute("data-selected-before-update", "true");
  await expect(conversation.getByText(CUSTOM_ACTION_REPLY, { exact: true })).toHaveCount(0);
  await visual.getByRole("button", { name: "Confirm seat" }).click();
  await expect(conversation.getByText(CUSTOM_ACTION_REPLY, { exact: true })).toBeVisible();
});

test("keeps the page title and summary visible when the saved visual cannot load", async ({ page }) => {
  await openSeededBot(page);
  await sendMessage(page, HTML_REPLY_PROMPT);
  await expectReady(page);
  await page.route("**/api/threads/*/surfaces/*", (route) => route.fulfill({ status: 503, json: { error: "unavailable" } }));
  await page.reload();
  const slot = chat(page).locator(".html-page-slot");
  await expect(slot.getByText("Reply page", { exact: true })).toBeVisible();
  await expect(slot.getByText("Offers a draft for the next turn.", { exact: true }).filter({ visible: true }).last()).toBeVisible();
  await expect(slot.getByText("Could not show this visual", { exact: true })).toBeVisible();
  await expect(slot.locator("iframe")).toHaveCount(0);
});
