import { expect, test } from "@playwright/test";
import { desktopFileChatFixture, SAMPLE_PATH, SAMPLE_TEXT } from "../../../packages/testkit/src/user-computer.e2e-fixture.ts";
import { assertE2eDatabaseUrl } from "./environment.ts";
import { chat, sendMessage } from "./helpers.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("a scripted bot reads the paired computer and chat identifies the result", async ({ context, page, baseURL }) => {
  const databaseUrl = process.env.DATABASE_URL;
  assertE2eDatabaseUrl(databaseUrl);
  if (!baseURL) throw new Error("Missing browser origin");
  const fixture = await desktopFileChatFixture(databaseUrl, baseURL);
  try {
    await context.addCookies([{
      name: "ownbot.session_token", value: fixture.cookie.slice("ownbot.session_token=".length), url: baseURL, httpOnly: true,
    }]);
    await context.route(/^https?:\/\/[^/]+\/api\//, async (route) => {
      const request = route.request();
      const response = await fixture.request(new Request(request.url(), {
        method: request.method(), headers: await request.allHeaders(), body: request.postData(),
      }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
    });
    await page.goto(`/b/${fixture.bot.id}`);
    await sendMessage(page, "List my home directory and read the sample file.");
    const conversation = chat(page);
    await conversation.getByRole("button", { name: /Thought for.*2 steps/ }).click();
    const card = conversation.locator('[data-tool="my_computer_read_file"]');
    await expect(card.getByText("on your computer", { exact: true })).toBeVisible();
    // The summary line names the path; the input and output blocks repeat it.
    await expect(card.locator("p").filter({ hasText: SAMPLE_PATH })).toBeVisible();
    await expect(card.getByText(`${Buffer.byteLength(SAMPLE_TEXT)} bytes`, { exact: true })).toBeVisible();
    await card.getByRole("button", { name: "Read file", exact: true }).click();
    await expect(card.getByText(SAMPLE_TEXT, { exact: false })).toBeVisible();
    expect(fixture.requests).toEqual(["files.list", "files.read"]);
  } finally {
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await fixture.close();
  }
});
