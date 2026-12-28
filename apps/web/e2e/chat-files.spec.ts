import { expect, test } from "@playwright/test";
import { chat, createBot, expectReady, sendMessage } from "./helpers.ts";
import { ATTACHMENT_PNG, HOLD_CHAT_QUEUE_TURN, RELEASE_CHAT_QUEUE_TURN } from "./environment.ts";

const notes = { name: "sample-notes.txt", mimeType: "text/plain", buffer: Buffer.from("Sample notes for this chat.") };

test("composer sends a PNG, a PDF, and a file without a registered format", async ({ page }) => {
  await page.goto("/");
  await createBot(page);
  await expectReady(page);
  const conversation = chat(page);
  const picker = conversation.locator('input[type="file"]');
  const png = { name: "sample.png", mimeType: "image/png", buffer: Buffer.from(ATTACHMENT_PNG, "base64") };
  const pdf = { name: "sample.pdf", mimeType: "application/octet-stream", buffer: Buffer.from("%PDF-1.7\n") };
  const extra = { name: "sample.odt", mimeType: "application/vnd.oasis.opendocument.text", buffer: Buffer.from("Sample opaque data.") };
  await expect(picker).not.toHaveAttribute("accept");
  const attachments = [png, pdf, extra];
  await picker.setInputFiles(attachments);
  const send = conversation.getByRole("button", { name: "Send message" });
  await expect(send).toBeEnabled();
  await send.click();
  for (const { name } of attachments) {
    await expect(conversation.getByRole("list", { name: "Files", exact: true }).getByText(name, { exact: true })).toBeVisible();
  }
  await expect(conversation.getByText(/copied to .*attachments\/.*sample\.png/)).toBeVisible();
  await expect(conversation.getByText(/copied to .*attachments\/.*sample\.pdf/)).toBeVisible();
  await expect(conversation.getByText(/copied to .*attachments\/.*sample\.odt/)).toBeVisible();
});

test("blocks sending during upload, retries a failed file, and keeps the draft with its chat", async ({ page }) => {
  await page.goto("/");
  const bot = await createBot(page);
  await expectReady(page);
  const conversation = chat(page);
  const files = conversation.getByRole("list", { name: "Files to send" });
  const picker = conversation.locator('input[type="file"]');
  await expect(conversation.getByRole("button", { name: "Attach files" })).toBeVisible();

  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/artifacts/uploads/*/*", async (route) => {
    await wait;
    await route.fulfill({ status: 503, json: { error: "storage_unavailable" } });
  }, { times: 1 });
  await picker.setInputFiles(notes);
  try {
    await expect(conversation.getByText("Wait for files to finish uploading.")).toBeVisible();
    await expect(conversation.getByRole("button", { name: "Send message" })).toBeDisabled();
  } finally { release(); }
  await expect(conversation.getByText("Retry or remove failed files before sending.")).toBeVisible();
  await files.getByRole("button", { name: `Retry ${notes.name}` }).click();
  await expect(conversation.getByText("Wait for files to finish uploading.")).toBeHidden();
  await expect(conversation.getByRole("button", { name: "Send message" })).toBeEnabled();

  const tabs = page.getByRole("navigation", { name: `Chats with ${bot.name}` });
  await tabs.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(files).toBeHidden();
  await tabs.getByRole("link", { name: "Main", exact: true }).click();
  await expect(files.getByText(notes.name, { exact: true })).toBeVisible();

  await page.route("**/api/agents/*/runs", (route) => route.fulfill({ status: 409, json: { error: "thread_busy" } }), { times: 1 });
  await conversation.getByRole("button", { name: "Send message" }).click();
  await expect(files.getByText(notes.name, { exact: true })).toBeVisible();
  await conversation.getByRole("button", { name: "Send message" }).click();
  await expect(conversation.getByRole("list", { name: "Files", exact: true }).getByText(notes.name, { exact: true })).toBeVisible();
  await expect(conversation.getByText(/copied to .*attachments\/.*sample-notes\.txt/)).toBeVisible();
  await page.reload();
  await expect(conversation.getByRole("list", { name: "Files", exact: true }).getByText(notes.name, { exact: true })).toBeVisible();
});

test("a file queued during a turn keeps its attachment when edited", async ({ page }) => {
  await page.goto("/");
  await createBot(page);
  await expectReady(page);
  const conversation = chat(page);
  await sendMessage(page, HOLD_CHAT_QUEUE_TURN);
  await expect(conversation.getByText("Waiting for a steered message.", { exact: false })).toBeVisible();
  await conversation.locator('input[type="file"]').setInputFiles(notes);
  const queueButton = conversation.getByRole("button", { name: "Queue message", exact: true });
  await expect(queueButton).toBeEnabled();
  await queueButton.click();
  const queue = conversation.getByRole("region", { name: "Queued messages" });
  await expect(queue.getByText(notes.name, { exact: true })).toBeVisible();
  await expect(queue.getByRole("button", { name: "Steer", exact: true })).toHaveCount(0);
  await queue.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(queue.getByText("Files will be kept.")).toBeVisible();
  await queue.getByRole("textbox", { name: "Edit queued message" }).fill("Read the attached notes");
  await queue.getByRole("button", { name: "Save", exact: true }).click();
  await expect(queue.getByText("Read the attached notes", { exact: true })).toBeVisible();
  const composer = conversation.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(RELEASE_CHAT_QUEUE_TURN);
  await composer.press("Enter");
  await expect(queue.getByText(notes.name, { exact: true })).toBeHidden();
  await expect(conversation.getByRole("list", { name: "Files", exact: true }).getByText(notes.name, { exact: true })).toBeVisible();
});
