import { FILE_PREVIEW_SIZE_HEADER, FILE_PREVIEW_TYPE_HEADER } from "@ownbot/contracts";
import { expect, test } from "@playwright/test";
import { ATTACH_FILES_PROMPT, ATTACHMENT_NOTES } from "./environment.ts";
import { chat, createBot, sendMessage } from "./helpers.ts";

test("previews a reply attachment in the right panel and in Computer Files at phone width", async ({ page }) => {
  await page.goto("/");
  const { name } = await createBot(page);
  const conversation = chat(page);
  await sendMessage(page, ATTACH_FILES_PROMPT);
  const approval = conversation.locator("section").filter({ has: page.getByRole("heading", { name: "Needs you", exact: true }) });
  await approval.getByRole("button", { name: "Allow once", exact: true }).click();
  const chip = conversation.getByRole("button", { name: "Preview notes.txt" });
  await chip.click();
  // A chat file opens as a tab in the right panel.
  const attachment = page.getByRole("complementary", { name: "Right panel", exact: true });
  await expect(attachment.locator("pre")).toHaveText(ATTACHMENT_NOTES.trim());
  await expect(attachment.getByText(`${Buffer.byteLength(ATTACHMENT_NOTES)} B`)).toBeVisible();
  await expect(attachment.getByRole("link", { name: "Download notes.txt" })).toHaveAttribute("download", "");
  // Closing the last file tab closes the panel.
  await attachment.getByRole("button", { name: "Close notes.txt", exact: true }).click();
  await expect(attachment).toBeHidden();

  const source = '<svg onload="window.previewRan = true"></svg>';
  await page.route("**/sandbox/screen/*", async (route) => {
    const url = new URL(route.request().url());
    expect(url.pathname.split("/").at(-1)).not.toBe("view");
    await route.fulfill({ json: { state: "running", generation: 2,
      ...(url.searchParams.has("desktop") ? { desktopAttached: false } : {}),
    } });
  });
  await page.route("**/sandbox/files?path=*", (route) => route.fulfill({
    json: { entries: [{ path: "source.svg", type: "file", size: Buffer.byteLength(source) }], truncated: false },
  }));
  await page.route("**/sandbox/files/download?*", async (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("path")).toBe("source.svg");
    expect(query.get("preview")).toBe("1");
    await route.fulfill({ body: source, headers: {
      "content-type": "text/plain; charset=utf-8",
      "content-length": String(Buffer.byteLength(source)),
      [FILE_PREVIEW_SIZE_HEADER]: String(Buffer.byteLength(source)),
      [FILE_PREVIEW_TYPE_HEADER]: "text/plain",
    } });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await conversation.getByRole("button", { name: "Open panel", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Right panel", exact: true });
  await panel.getByRole("button", { name: "Computer", exact: true }).click();
  await panel.getByRole("button", { name: "Open", exact: true }).click();
  const computer = page.getByRole("dialog", { name: `${name}’s computer` });
  await computer.getByRole("tab", { name: "Files" }).click();
  const row = computer.getByRole("button", { name: "Preview source.svg" });
  await row.click();
  const file = computer.getByRole("dialog", { name: "source.svg" });
  await expect(file.locator("pre")).toHaveText(source);
  await expect(file.locator("svg[onload]")).toHaveCount(0);
  await expect(file.getByRole("link", { name: "Download source.svg" })).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(file).toBeHidden();
  await expect(computer).toBeVisible();
  await expect(row).toBeFocused();
});
