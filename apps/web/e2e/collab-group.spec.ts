import { CHANNEL_ASSIGNMENT_LIMIT } from "@ownbot/contracts";
import { expect, test, type Page } from "@playwright/test";
import { ASK_PROMPT, FILE_PROMPT, REPORT_CONTENT } from "./environment.ts";
import { chat, seedBot, sendMessage } from "./helpers.ts";

async function groupWith(page: Page, count: number) {
  await page.goto("/");
  const bots = await Promise.all(Array.from({ length: count }, () => seedBot(page)));
  const headers = { origin: new URL(page.url()).origin };
  const created = await page.request.post("/api/channels", { headers, data: { name: `Team ${bots[0]!.id.slice(0, 6)}` } });
  expect(created.status()).toBe(201);
  const { id } = await created.json() as { id: string };
  for (const bot of bots) expect((await page.request.put(`/api/channels/${id}/members/${bot.id}`, { headers })).status()).toBe(200);
  await page.goto(`/groups/${id}`);
  return bots;
}

async function sendToGroup(page: Page, text: string) {
  const composer = page.getByRole("combobox", { name: "Message", exact: true });
  await composer.fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

test("answers a member's question in the group", async ({ page }) => {
  const [writer] = await groupWith(page, 1);
  await sendToGroup(page, `@${writer!.name} ${ASK_PROMPT}`);
  const main = page.getByRole("main");
  const question = main.getByRole("region", { name: `Question from ${writer!.name}` });
  await expect(question.getByText("Which colour?", { exact: true })).toBeVisible({ timeout: 30_000 });
  await question.getByRole("textbox", { name: "Answer to Which colour?" }).fill("Green");
  await question.getByRole("button", { name: "Submit answers" }).click();
  await expect(main.getByText("You chose Green.", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(question).toBeHidden();
});

test("a member transfers its group task and the new owner answers in the group", async ({ page }) => {
  const [writer, reviewer] = await groupWith(page, 2);
  await sendToGroup(page, `@${writer!.name} transfer to ${reviewer!.id}`);
  const main = page.getByRole("main");
  const history = main.getByRole("list", { name: "Group history", exact: true });
  await expect(history.getByText(`@${reviewer!.name} Please review part 1`, { exact: true })).toBeVisible({ timeout: 30_000 });
  // The new owner answers; the transferring turn's own text is not posted.
  // The fake echoes its turn, which ends with the brief: "Expected result: Short notes."
  const reviewerMessages = history.getByRole("listitem").filter({
    has: page.getByRole("button", { name: `Reply to ${reviewer!.name}`, exact: true }),
  });
  await expect(reviewerMessages.getByText("Expected result: Short notes.", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(main.getByText("Handed it over.")).toHaveCount(0);
});

test("a request that reaches the assignment limit pauses with one card naming the bots; Cancel drops it", async ({ page }) => {
  const [writer, reviewer] = await groupWith(page, 2);
  await sendToGroup(page, `@${writer!.name} assign eleven parts to ${reviewer!.id}`);
  const card = page.getByRole("region", { name: "Paused work" });
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  await expect(card).toContainText(`This request reached ${CHANNEL_ASSIGNMENT_LIMIT} assignments.`);
  await expect(card).toContainText(writer!.name);
  await card.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(card).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("region", { name: "Paused work" })).toHaveCount(0);
});

test("the person adds a group memory in the settings and forgets it", async ({ page }) => {
  await groupWith(page, 1);
  await page.getByRole("button", { name: "Group settings" }).click();
  const memories = page.getByRole("region", { name: "Memories" });
  await memories.getByRole("textbox", { name: "New memory" }).fill("Prices are in euros.");
  await memories.getByRole("button", { name: "Add", exact: true }).click();
  await expect(memories.getByText("Prices are in euros.", { exact: true })).toBeVisible();
  await expect(memories.getByText("You", { exact: true })).toBeVisible();
  await memories.getByRole("button", { name: "Forget Prices are in euros." }).click();
  await expect(memories.getByText("No memories yet.")).toBeVisible();
});

test("a bot hands a request to a group from its own chat and the member answers in the group", async ({ page }) => {
  const [writer, reviewer] = await groupWith(page, 2);
  const groupUrl = page.url();
  const channelId = groupUrl.match(/\/groups\/([^/?#]+)/)![1]!;
  let releaseHistory!: () => void;
  const historyReady = new Promise<void>((resolve) => { releaseHistory = resolve; });
  await page.route("**/api/threads/*/messages", async (route) => {
    await historyReady;
    await route.continue();
  });
  await writer!.sidebarLink.click();
  const conversation = chat(page);
  const composer = conversation.getByRole("textbox", { name: "Message", exact: true });
  const send = conversation.getByRole("button", { name: "Send message", exact: true });
  try {
    await expect(send).toBeDisabled();
    await expect(composer).not.toBeEditable();
  } finally {
    releaseHistory();
  }
  await sendMessage(page, `hand off to group ${channelId} for ${reviewer!.id}`);
  await expect(chat(page).getByText("Handed it to the group.", { exact: false })).toBeVisible({ timeout: 30_000 });
  await page.goto(groupUrl);
  const main = page.getByRole("main");
  await expect(main.getByText("Please check the launch plan", { exact: false }).first()).toBeVisible();
  // The member's answer: the fake echoes its turn, which ends with the request.
  await expect(main.getByText(/You said/).first()).toBeVisible({ timeout: 30_000 });
});

test("a bot hands a workspace file to a group and the person can download it", async ({ page }) => {
  const [writer, reviewer] = await groupWith(page, 2);
  const groupUrl = page.url();
  const channelId = new URL(groupUrl).pathname.split("/").at(-1)!;
  const policy = await page.request.post(`/api/bots/${writer!.id}/policy-rules`, {
    headers: { origin: new URL(groupUrl).origin },
    data: { tool: "write_file" },
  });
  expect(policy.ok()).toBe(true);
  // The group tab stays open while a sender in a second tab posts the file.
  const sender = await page.context().newPage();
  await sender.goto(`/b/${writer!.id}`);
  await sendMessage(sender, `hand off to group ${channelId} for ${reviewer!.id} ${FILE_PROMPT}`);
  await expect(chat(sender).getByText("Handed it to the group.", { exact: false })).toBeVisible({ timeout: 30_000 });
  const preview = page.getByRole("button", { name: "Preview report.md", exact: true });
  await expect(preview).toBeVisible();
  await page.reload();
  await preview.click();
  const download = page.getByRole("dialog", { name: "report.md" }).getByRole("link", { name: "Download report.md" });
  const response = await page.request.get((await download.getAttribute("href"))!);
  expect(response.status()).toBe(200);
  expect(await response.text()).toBe(REPORT_CONTENT);
});

test("the person resets the group context; the divider stays after a reload", async ({ page }) => {
  const [writer] = await groupWith(page, 1);
  await sendToGroup(page, `@${writer!.name} hello`);
  const main = page.getByRole("main");
  await expect(main.getByText("You said", { exact: false }).first()).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Group settings" }).click();
  const context = page.getByRole("region", { name: "Context" });
  await context.getByRole("button", { name: "Reset context…" }).click();
  await context.getByRole("button", { name: "Reset context", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("separator", { name: "Context reset" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("separator", { name: "Context reset" })).toBeVisible();
});

test("the person creates a group routine in the settings; Run now posts it and the member answers in the group", async ({ page }) => {
  await groupWith(page, 1);
  await page.getByRole("button", { name: "Group settings" }).click();
  const routines = page.getByRole("region", { name: "Routines" });
  await routines.getByRole("button", { name: "Create routine" }).click();
  await routines.getByRole("textbox", { name: "Name" }).fill("Standup");
  await routines.getByRole("textbox", { name: "Instruction" }).fill("Post the standup notes");
  await routines.getByRole("button", { name: "Save routine" }).click();
  await expect(routines.getByText("Standup", { exact: true })).toBeVisible();
  await routines.getByRole("button", { name: "Run now" }).click();
  await expect(routines.getByText("Posted to the group.")).toBeVisible();
  await page.keyboard.press("Escape");
  const main = page.getByRole("main");
  await expect(main.getByText("Routine: Standup").first()).toBeVisible({ timeout: 30_000 });
  await expect(main.getByText(/You said/).first()).toBeVisible({ timeout: 30_000 });
});
