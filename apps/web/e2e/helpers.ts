import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { BotResponseSchema, ThreadHistoryResponseSchema, ThreadsResponseSchema } from "@ownbot/contracts";
import { WELCOME_GREETING } from "./environment.ts";

export async function createBot(page: Page, provider: "claude" | "codex" | "opencode" = "claude") {
  const name = `E2E bot ${randomUUID().slice(0, 8)}`;
  await page.getByRole("button", { name: "New bot or group" }).click();
  await page.getByRole("menuitem", { name: "New bot", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New bot" });
  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(name);
  await dialog.getByLabel("Provider", { exact: true }).selectOption(provider);
  await dialog.getByRole("button", { name: "Create bot", exact: true }).click();
  await expect(dialog).toBeHidden();
  const sidebarLink = page.getByRole("navigation", { name: "Bots", exact: true }).getByRole("link", { name: new RegExp(name) });
  await expect(sidebarLink).toHaveAttribute("aria-current", "page");
  // The specs start once the setup turn is over.
  if (provider === "claude") {
    await chat(page).getByRole("region", { name: `Question from ${name}` }).getByRole("button", { name: "Skip question" }).click();
    await expect(chat(page).getByText("Message me whenever you are ready.", { exact: true })).toBeVisible();
  } else {
    await expect(chat(page).getByText(WELCOME_GREETING, { exact: true })).toBeVisible();
  }
  await expectReady(page);
  return { name, sidebarLink };
}

export async function seedBot(page: Page) {
  const response = await page.request.post("/api/bots", {
    headers: { origin: new URL(page.url()).origin },
    data: { name: `E2E bot ${randomUUID().slice(0, 8)}`, runtime: { kind: "cli", provider: "claude" } },
  });
  expect(response.status()).toBe(201);
  const { bot: { id, name } } = BotResponseSchema.parse(await response.json());
  const sidebarLink = page.getByRole("navigation", { name: "Bots", exact: true }).getByRole("link", { name: new RegExp(name) });
  return { id, name, sidebarLink };
}

/** Open a bot whose setup does not need a welcome turn. */
export async function openSeededBot(page: Page) {
  await page.goto("/", { waitUntil: "commit" });
  const bot = await seedBot(page);
  await page.goto(`/b/${bot.id}`, { waitUntil: "commit" });
  await expect(chat(page).getByRole("heading", { level: 1, name: bot.name, exact: true })).toBeVisible();
  return bot;
}

export function chat(page: Page) {
  return page.getByRole("region", { name: "Chat", exact: true });
}

export async function sendMessage(page: Page, message: string) {
  const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(message);
  await chat(page).getByRole("button", { name: "Send message", exact: true }).click();
}

export async function expectReady(page: Page) {
  await expect(chat(page).getByRole("button", { name: "Send message", exact: true })).toBeVisible();
}

export async function updateShownVisual(page: Page, botId: string, fixture: "plans" | "seat map" | "page") {
  const { threads } = ThreadsResponseSchema.parse(await (await page.request.get(`/api/bots/${botId}/threads`)).json());
  const { messages } = ThreadHistoryResponseSchema.parse(await (await page.request.get(`/api/threads/${threads[0]!.id}/messages`)).json());
  const surfaces = messages.flatMap((message) => message.surfaces ?? []);
  expect(surfaces).toHaveLength(1);
  const { surfaceId, revision } = surfaces[0]!;
  await sendMessage(page, `Update the ${fixture} fixture ${surfaceId} at revision ${revision}.`);
}
