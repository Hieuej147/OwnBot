import { expect, test } from "@playwright/test";
import { chat, createBot } from "./helpers.ts";

test("Run now on a paused routine runs it and its history shows the reply", async ({ page }) => {
  await page.goto("/");
  const { sidebarLink } = await createBot(page);
  const botId = (await sidebarLink.getAttribute("href"))!.match(/^\/b\/([^/]+)$/)![1]!;
  const headers = { origin: new URL(page.url()).origin };
  const created = await page.request.post("/api/routines", { headers, data: { botId, name: "Daily brief", prompt: "routine check", cron: "0 9 * * *" } });
  expect(created.status()).toBe(201);
  const { schedule } = await created.json() as { schedule: { id: string; timezone: string } };
  expect((await page.request.post(`/api/routines/${schedule.id}/disable`, { headers })).status()).toBe(200);
  // A second routine with the same name is refused.
  expect((await page.request.post("/api/routines", { headers, data: { botId, name: "daily brief", prompt: "x", cron: "0 9 * * *" } })).status()).toBe(409);

  await chat(page).getByRole("button", { name: "Open panel", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Right panel" });
  await panel.getByRole("button", { name: "Routines", exact: true }).click();
  await panel.getByRole("button", { name: "Open routine Daily brief" }).click();
  await panel.getByRole("button", { name: "Run now" }).click();
  await panel.getByRole("button", { name: "History", exact: true }).click();
  const runs = panel.getByRole("list", { name: "Runs" });
  await expect(runs.getByText("Replied", { exact: false })).toBeVisible({ timeout: 30_000 });
  await expect(runs.getByRole("link", { name: "Open reply" })).toBeVisible();
});
