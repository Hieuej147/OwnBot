import { expect, test } from "@playwright/test";
import { desktopFileChatFixture, SAMPLE_COMMAND, SAMPLE_OUTPUT, SAMPLE_PATH, SAMPLE_TEXT, SAMPLE_WINDOWS } from "../../../packages/testkit/src/user-computer.e2e-fixture.ts";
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

test("a desktop command waits locally, streams output and shows its exit code", async ({ context, page, baseURL }) => {
  const databaseUrl = process.env.DATABASE_URL;
  assertE2eDatabaseUrl(databaseUrl);
  if (!baseURL) throw new Error("Missing browser origin");
  const fixture = await desktopFileChatFixture(databaseUrl, baseURL, true);
  try {
    await context.addCookies([{
      name: "ownbot.session_token", value: fixture.cookie.slice("ownbot.session_token=".length), url: fixture.url, httpOnly: true,
    }]);
    await page.goto(`${fixture.url}/bots/${fixture.bot.id}/computer`);
    const grant = page.getByRole("switch", { name: "Can use my computer", exact: true });
    const commandSetting = page.getByRole("switch", { name: "Run commands and control the screen without asking", exact: true });
    await expect(grant).toBeVisible();
    await expect(commandSetting).toHaveCount(0);
    await grant.click();
    await expect(commandSetting).toBeVisible();
    await expect(commandSetting).not.toBeChecked();
    await commandSetting.click();
    await expect(commandSetting).toBeChecked();
    await grant.click();
    await expect(commandSetting).toHaveCount(0);
    await grant.click();
    await expect(commandSetting).toBeVisible();
    await expect(commandSetting).not.toBeChecked();

    await page.goto(`${fixture.url}/b/${fixture.bot.id}`);
    await sendMessage(page, "Run the sample command on my computer.");
    const card = chat(page).locator('[data-tool="my_computer_run_command"]');
    await expect(card.getByText("Waiting for approval on your computer…", { exact: true })).toBeVisible();
    await expect(card.getByText("on your computer", { exact: true })).toBeVisible();
    await expect(card.getByText(SAMPLE_COMMAND, { exact: true })).toBeVisible();
    await expect(card.getByText("Working directory ~", { exact: true })).toBeVisible();
    fixture.approve();
    await expect(card.getByRole("log", { name: "Command output" })).toContainText(SAMPLE_OUTPUT);
    await expect(card.getByText("Waiting for approval on your computer…", { exact: true })).toHaveCount(0);
    fixture.finish();
    await expect(card.getByText("Output · Exit code 0", { exact: true })).toBeVisible();
    expect(fixture.requests).toEqual(["command.run"]);
  } finally {
    await page.close();
    await fixture.close();
  }
});

test("desktop edits show a collapsed diff and search reports the match count", async ({ context, page, baseURL }) => {
  const databaseUrl = process.env.DATABASE_URL;
  assertE2eDatabaseUrl(databaseUrl);
  if (!baseURL) throw new Error("Missing browser origin");
  const fixture = await desktopFileChatFixture(databaseUrl, baseURL, false, true);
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
    await sendMessage(page, "Edit the sample file and search for sample.");
    const conversation = chat(page);
    await conversation.getByRole("button", { name: /Thought for.*2 steps/ }).click();
    const edit = conversation.locator('[data-tool="my_computer_edit_file"]');
    await expect(edit.getByText("on your computer", { exact: true })).toBeVisible();
    const diff = edit.locator('pre[aria-label="File diff"]');
    await expect(diff).toBeHidden();
    await edit.getByRole("button", { name: "Edit file", exact: true }).click();
    await expect(diff.locator(".text-destructive").filter({ hasText: "-Sample text" })).toBeVisible();
    await expect(diff.locator(".text-success").filter({ hasText: "+Updated sample text." })).toBeVisible();
    const search = conversation.locator('[data-tool="my_computer_search"]');
    await expect(search.getByText("sample", { exact: true })).toBeVisible();
    await expect(search.getByText("2 matches", { exact: true })).toBeVisible();
    expect(fixture.requests).toEqual(["files.edit", "files.search"]);
  } finally {
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await fixture.close();
  }
});

test("a fake desktop screenshot stays out of the chat and a click shows its coordinates", async ({ context, page, baseURL }) => {
  const databaseUrl = process.env.DATABASE_URL;
  assertE2eDatabaseUrl(databaseUrl);
  if (!baseURL) throw new Error("Missing browser origin");
  const fixture = await desktopFileChatFixture(databaseUrl, baseURL, false, false, true);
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
    await sendMessage(page, "Take a screenshot and click the sample point.");
    const conversation = chat(page);
    const screenshot = conversation.locator('[data-tool="my_computer_screenshot"]');
    await expect(conversation.locator('[data-tool="my_computer_click"]').getByText("Clicked at 0, 0")).toBeVisible();
    // Only the model sees the screen: the chat shows no image and the host keeps no copy.
    await expect(screenshot).toBeVisible();
    await expect(screenshot.getByRole("img")).toHaveCount(0);
    expect(await fixture.storedFiles()).toEqual([]);
    await expect(conversation.getByText("Screen control ended", { exact: true })).toBeVisible();
    expect(fixture.requests.filter((type) => type !== "screen.watch")).toEqual(["screen.capture", "screen.input", "screen.end"]);
  } finally {
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await fixture.close();
  }
});

test("a bot lists windows across monitors before activating one and taking a screenshot", async ({ context, page, baseURL }) => {
  const databaseUrl = process.env.DATABASE_URL;
  assertE2eDatabaseUrl(databaseUrl);
  if (!baseURL) throw new Error("Missing browser origin");
  const fixture = await desktopFileChatFixture(databaseUrl, baseURL, false, false, "windows");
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
    await sendMessage(page, "List my windows, activate the calendar, and take a screenshot.");
    const conversation = chat(page);
    const list = conversation.locator('[data-tool="my_computer_windows"]');
    for (const { title } of SAMPLE_WINDOWS) await expect(list.getByText(title, { exact: true })).toBeVisible();
    const activate = conversation.locator('[data-tool="my_computer_activate_window"]');
    await expect(activate.getByText("Brought the window to the front")).toBeVisible();
    await expect(list.getByText("Screen control ended", { exact: true })).toBeVisible();
    expect(fixture.requests.filter((type) => type !== "screen.watch"))
      .toEqual(["windows.list", "windows.activate", "screen.capture", "screen.end"]);
  } finally {
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await fixture.close();
  }
});
