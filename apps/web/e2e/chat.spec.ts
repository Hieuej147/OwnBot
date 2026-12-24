import { expect, test, type Page } from "@playwright/test";
import { APPROVAL_PROMPT, ATTACH_FILES_PROMPT, ATTACHMENT_NOTES, ASK_PROMPT, CONFIRM_PROMPT, FAIL_AFTER_ATTACH_PROMPT, HOLD_NATIVE_ANSWER_PROMPT, NATIVE_ASK_PROMPT, RELEASE_CHAT_QUEUE_TURN } from "./environment.ts";
import { chat, createBot, expectReady, sendMessage } from "./helpers.ts";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await createBot(page);
  await expectReady(page);
});

test("streams answers to two messages in the same thread", async ({ page }) => {
  const conversation = chat(page);
  const threadUrl = page.url();
  await sendMessage(page, "First question");
  const firstAnswer = conversation.getByText("You said First question.", { exact: true });
  await expect(firstAnswer).toBeVisible();
  await expectReady(page);

  await sendMessage(page, "Second question");
  await expect(conversation.getByText("You said Second question.", { exact: true })).toBeVisible();
  await expect(firstAnswer).toBeVisible();
  await expect(page).toHaveURL(threadUrl);
  await expectReady(page);
});

test("moves a new question to the top and shows its answer below it", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const conversation = chat(page);
  for (const turn of [1, 2, 3, 4, 5, 6]) {
    await sendMessage(page, `Earlier question ${turn}`);
    await expect(conversation.getByText(`You said Earlier question ${turn}.`, { exact: true })).toBeVisible();
    await expectReady(page);
  }
  await sendMessage(page, "Anchored question");
  const answer = conversation.getByText("You said Anchored question.", { exact: true });
  await expect(answer).toBeVisible();
  await expectReady(page);
  const question = conversation.getByText("Anchored question", { exact: true });
  // Anchored at the top of the chat, not left near the composer at the bottom.
  await expect.poll(async () => (await question.boundingBox())?.y ?? Infinity).toBeLessThan(720 * 0.35);
  await expect(answer).toBeInViewport();
});

async function approveReplyAttachments(page: Page) {
  const approval = chat(page).locator("section").filter({
    has: page.getByRole("heading", { name: "Needs you", exact: true }),
  });
  await expect(approval.getByText("wants to: attach_files")).toBeVisible();
  await approval.getByRole("button", { name: "Allow once", exact: true }).click();
}

test("attaches a workspace image and file to a reply and restores them after reload", async ({ page }) => {
  const conversation = chat(page);
  await sendMessage(page, ATTACH_FILES_PROMPT);
  await approveReplyAttachments(page);
  const image = conversation.getByRole("img", { name: "screenshot.png", exact: true });
  const file = conversation.getByRole("button", { name: "Preview notes.txt", exact: true });
  await expect(image).toBeVisible();
  await expect(file).toBeVisible();
  await page.reload();
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth)).toBe(24);
  await conversation.getByRole("button", { name: "Enlarge screenshot.png" }).click();
  const preview = page.getByRole("dialog", { name: "screenshot.png" });
  await expect(preview.getByRole("img", { name: "screenshot.png" })).toBeVisible();
  await preview.getByRole("button", { name: "Close", exact: true }).click();
  await file.click();
  const downloadLink = page.getByRole("complementary", { name: "Right panel", exact: true }).getByRole("link", { name: "Download notes.txt" });
  await expect(downloadLink).toHaveAttribute("download", "");
  const download = await page.request.get((await downloadLink.getAttribute("href"))!);
  expect(download.status()).toBe(200);
  expect(await download.text()).toBe(ATTACHMENT_NOTES);
});

test("retains committed reply attachments when the provider fails before replying", async ({ page }) => {
  const conversation = chat(page);
  await sendMessage(page, FAIL_AFTER_ATTACH_PROMPT);
  await approveReplyAttachments(page);
  const notice = conversation.getByRole("alert").filter({ hasText: "Provider failed." });
  const file = conversation.getByRole("button", { name: "Preview notes.txt", exact: true });
  await expect(notice).toBeVisible();
  await expect(file).toBeVisible();
  await page.reload();
  await expect(notice).toBeVisible();
  await expect(file).toBeVisible();
});

test("answers the bot's question in its private chat", async ({ page }) => {
  const conversation = chat(page);
  await sendMessage(page, ASK_PROMPT);
  const question = conversation.getByRole("region", { name: /^Question from / });
  await expect(question.getByText("Which colour?", { exact: true })).toBeVisible();
  const submit = question.getByRole("button", { name: "Submit answers" });
  await expect(submit).toBeDisabled();
  await question.getByRole("button", { name: "Blue", exact: true }).click();
  await expect(conversation.getByText("You chose Blue.", { exact: true })).toBeVisible();
  await expect(question).toBeHidden();
});

test("returns a multi-select answer to Claude's native tool", async ({ page }) => {
  const conversation = chat(page);
  await sendMessage(page, NATIVE_ASK_PROMPT);
  const question = conversation.getByRole("region", { name: /^Question from / });
  await expect(question.getByRole("heading", { name: "Which colours should we use?" })).toBeVisible();
  await question.getByRole("button", { name: "Red A warm accent" }).click();
  await question.getByRole("button", { name: "Blue A cool accent" }).click();
  await question.getByRole("button", { name: "Submit answers" }).click();
  await expect(conversation.getByText("Claude received Red, Blue.", { exact: true })).toBeVisible();
  await expect(question).toBeHidden();
});

test("keeps earlier messages visible without a skeleton while resuming an answered question", async ({ page }) => {
  const conversation = chat(page);
  const earlierReply = conversation.getByText("You said Keep this earlier message.", { exact: true });
  await sendMessage(page, "Keep this earlier message");
  await expect(earlierReply).toBeVisible();
  await expectReady(page);

  await sendMessage(page, HOLD_NATIVE_ANSWER_PROMPT);
  const question = conversation.getByRole("region", { name: /^Question from / });
  await question.getByRole("button", { name: "Blue A cool accent" }).click();
  await question.getByRole("button", { name: "Submit answers" }).click();
  const liveReply = conversation.getByText("Claude received Blue. Waiting for a steered message.");
  await expect(liveReply).toBeVisible();

  // Reload while the fake provider is still waiting for the release message.
  await page.reload();
  await expect(liveReply).toBeVisible();
  await expect(earlierReply).toBeVisible();
  await expect(conversation.getByText(HOLD_NATIVE_ANSWER_PROMPT, { exact: true })).toBeVisible();
  await expect(conversation.getByRole("status", { name: "Loading messages" })).toHaveCount(0);

  await conversation.getByRole("textbox", { name: "Message", exact: true }).fill(RELEASE_CHAT_QUEUE_TURN);
  await conversation.getByRole("button", { name: "Queue message", exact: true }).click();
  await expectReady(page);
});

test("reloads a confirm card and sends the selected action and values to the tool", async ({ page }) => {
  await sendMessage(page, CONFIRM_PROMPT);
  const card = chat(page).getByRole("region", { name: "Publish this draft?" });
  await expect(card.getByText("The launch is on Tuesday.")).toBeVisible();
  await page.reload();
  await expect(card.getByText("Project team")).toBeVisible();
  await card.getByRole("combobox", { name: "Channel" }).selectOption("Announcements");
  await card.getByRole("button", { name: "Publish", exact: true }).click();
  await card.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(chat(page).getByText("Confirm result: publish in Announcements.", { exact: true })).toBeVisible();
  await expect(card).toBeHidden();
});

for (const { decision, reply } of [
  { decision: "Allow once", reply: "Ran it." },
  { decision: "Deny", reply: "Skipped it." },
]) {
  test(`reports the outcome after choosing ${decision} on the approval card`, async ({ page }) => {
    const conversation = chat(page);
    await sendMessage(page, APPROVAL_PROMPT);
    const card = conversation.locator("section").filter({
      has: page.getByRole("heading", { name: "Needs you", exact: true }),
    });
    await expect(card).toBeVisible();
    await expect(card.getByText("run_command", { exact: true })).toBeVisible();
    await expect(conversation.getByText(`You said ${APPROVAL_PROMPT}.`, { exact: true })).toBeVisible();
    await card.getByRole("button", { name: decision, exact: true }).click();
    await expect(conversation.getByText(reply, { exact: true })).toBeVisible();
    await expect(card).toBeHidden();
    await expectReady(page);
    await expect(conversation.getByRole("button", { name: "Dismiss error", exact: true })).toBeHidden();
  });
}

test("waits for the person to finish a Claude CLI hand-off", async ({ page }) => {
  const conversation = chat(page);
  const main = await conversation.getByRole("link", { name: "Main", exact: true }).getAttribute("href");
  const botId = main?.match(/^\/b\/([^/]+)$/)?.[1];
  expect(botId).toBeTruthy();
  const rule = await page.request.post("/api/approvals/rules", {
    headers: { origin: new URL(page.url()).origin },
    data: { botId, effect: "hand_off", match: { tools: ["run_command"] } },
  });
  expect(rule.status()).toBe(201);
  await sendMessage(page, APPROVAL_PROMPT);
  const card = conversation.locator("section").filter({
    has: page.getByRole("heading", { name: "Needs you", exact: true }),
  });
  const confirmation = card.getByRole("button", { name: "I did it myself", exact: true });
  const result = conversation.getByText("The person did this themselves. Do not repeat this action.", { exact: true });
  await expect(confirmation).toBeVisible();
  await expect(card.getByText("A rule hands this kind of action to the person.", { exact: true })).toBeVisible();
  await expect(result).toBeHidden();
  await confirmation.click();
  // The collapsed tool card holds the same text; the bot's answer is the visible one.
  await expect(result.filter({ visible: true }).first()).toBeVisible();
  await expect(card).toBeHidden();
  await expect(conversation.getByText("Ran it.", { exact: true })).toBeHidden();
  await expectReady(page);
});
