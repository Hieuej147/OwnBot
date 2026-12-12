import { expect, test } from "@playwright/test";
import { chat, createBot, expectReady, sendMessage } from "./helpers.ts";

for (const { provider, before, after } of [
  { provider: "claude", before: 85, after: 20 },
  { provider: "codex", before: 65, after: 25 },
] as const) {
  test(`${provider} shows context usage and keeps a manual compaction divider after reload`, async ({ page }) => {
    await page.goto("/");
    await createBot(page, provider);
    await sendMessage(page, "Keep this earlier exchange");
    const conversation = chat(page);
    await expect(conversation.getByText("You said Keep this earlier exchange.", { exact: true })).toBeVisible();
    await expectReady(page);
    const meter = conversation.getByRole("meter", { name: "Context usage" });
    await expect(meter).toHaveText(`${before}%`);
    await expect(meter).toHaveAttribute("title", `${before} / 100 tokens`);
    await conversation.getByRole("button", { name: "Composer menu" }).click();
    await page.getByRole("menuitem", { name: "Compact context" }).click();
    const divider = conversation.getByRole("separator", { name: "Context compacted" });
    await expect(divider).toHaveCount(1);
    await expect(meter).toHaveText(`${after}%`);
    await page.reload();
    await expect(divider).toHaveCount(1);
    await expect(conversation.getByText("You said Keep this earlier exchange.", { exact: true })).toBeVisible();
  });
}

test("explains why a short chat cannot be compacted manually", async ({ page }) => {
  await page.goto("/");
  await createBot(page);
  await sendMessage(page, "Keep this chat short");
  const conversation = chat(page);
  await expect(conversation.getByRole("meter", { name: "Context usage" })).toHaveText("13%");
  await expectReady(page);
  await conversation.getByRole("button", { name: "Composer menu" }).click();
  await expect(page.getByRole("menuitem", { name: "Compact context" })).toBeDisabled();
  await expect(page.getByText("Nothing to compact yet.")).toBeVisible();
});

test("rotates an ACP session on the next turn and includes the previous conversation", async ({ page }) => {
  await page.goto("/");
  await createBot(page, "opencode");
  const conversation = chat(page);
  const divider = conversation.getByRole("separator", { name: "Context compacted" });
  await sendMessage(page, "First ACP context turn");
  await expect(conversation.getByText("First ACP turn answered.", { exact: true })).toBeVisible();
  await expect(conversation.getByRole("meter", { name: "Context usage" })).toHaveText("85%");
  await expectReady(page);
  await expect(divider).toHaveCount(0);
  await sendMessage(page, "Second ACP context turn");
  await expect(conversation.getByText("Previous conversation received.", { exact: true })).toBeVisible();
  await expect(divider).toHaveCount(1);
  await page.reload();
  await expect(divider).toHaveCount(1);
});
