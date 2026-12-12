import { randomUUID } from "node:crypto";
import { crc32 } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";
import { CHECK_SKILL_PLUGIN_TURN, SKILL_PLUGIN_ABSENT, SKILL_PLUGIN_LOADED } from "./environment.ts";
import { chat, createBot, expectReady, sendMessage } from "./helpers.ts";

function storedZip(files: Record<string, string>) {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [path, content] of Object.entries(files)) {
    const name = Buffer.from(path);
    const data = Buffer.from(content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    header.copy(directory, 6, 4);
    directory.writeUInt32LE(offset, 42);
    local.push(header, name, data);
    central.push(directory, name);
    offset += header.length + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(local.length / 3, 8);
  end.writeUInt16LE(local.length / 3, 10);
  end.writeUInt32LE(central.reduce((size, item) => size + item.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

async function botSkills(page: Page) {
  await chat(page).getByRole("button", { name: "Bot settings", exact: true }).click();
  await page.getByRole("region", { name: "Knows", exact: true }).getByRole("button", { name: /^Skills\b/ }).click();
  return page.getByRole("region", { name: "Skills", exact: true });
}

test("finds a built-in skill by category, source and search", async ({ page }) => {
  await page.goto("/settings");
  await page.getByRole("link", { name: "Skills", exact: true }).click();
  await page.getByLabel("Category", { exact: true }).selectOption("coding");
  await page.getByLabel("Source", { exact: true }).selectOption("pstack");
  await page.getByRole("searchbox", { name: "Search skills" }).fill("POTETO MODE");
  const library = page.getByRole("list", { name: "Skill library", exact: true });
  await expect(library.getByRole("heading", { name: "Coding", exact: true })).toBeVisible();
  const skill = library.getByRole("button", { name: "pstack-poteto-mode", exact: true });
  await expect(skill).toBeVisible();
  await skill.click();
  const detail = page.getByRole("region", { name: "pstack-poteto-mode revisions" });
  await expect(detail.getByText("pstack · MIT · Lauren Tan · Coding", { exact: true })).toBeVisible();
  await expect(detail.getByRole("button", { name: "Copy to my library" })).toBeVisible();
  await page.getByLabel("Source", { exact: true }).selectOption("openai");
  await expect(page.getByText("No skills match your filters.")).toBeVisible();
});

test("selects a skill from scratch and lists enabled skills first in the filtered bot panel", async ({ page }) => {
  const name = `Skills bot ${randomUUID().slice(0, 8)}`;
  await page.goto("/");
  await page.getByRole("button", { name: "New bot or group" }).click();
  await page.getByRole("menuitem", { name: "New bot", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New bot" });
  await dialog.getByLabel("Name", { exact: true }).fill(name);
  await dialog.getByLabel("Provider", { exact: true }).selectOption("codex");
  await dialog.getByText("Skills", { exact: true }).click();
  await dialog.getByRole("searchbox", { name: "Search skills" }).fill("make-bot-ui");
  const option = dialog.getByRole("listitem").filter({ hasText: "pstack-make-bot-ui" });
  await expect(option.getByText("May not fit OwnBot. Uses a Grok Bot webhook workflow.")).toBeVisible();
  await option.getByRole("button", { name: "Enable", exact: true }).click();
  await dialog.getByRole("button", { name: "Create bot", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(chat(page).getByRole("heading", { level: 1, name, exact: true })).toBeVisible();

  const panel = await botSkills(page);
  const skills = panel.getByRole("list", { name: "Bot skills" });
  const first = skills.getByRole("listitem").first();
  await expect(first).toContainText("pstack-make-bot-ui");
  await expect(first.getByRole("button", { name: "Disable" })).toBeVisible();
  await panel.getByLabel("Category", { exact: true }).selectOption("coding");
  await panel.getByLabel("Source", { exact: true }).selectOption("pstack");
  await panel.getByRole("searchbox", { name: "Search skills" }).fill("make-bot-ui");
  await expect(skills.getByRole("listitem")).toHaveCount(1);
  await panel.getByLabel("Source", { exact: true }).selectOption("anthropic");
  await expect(panel.getByText("No skills match your filters.")).toBeVisible();
});

test("Claude allowlists only the enabled library skill and unloads its plugin when disabled", async ({ page }) => {
  const slug = `release-notes-${randomUUID().slice(0, 8)}`;
  await page.goto("/settings/skills");
  await page.getByRole("button", { name: "New skill", exact: true }).click();
  const form = page.getByRole("form", { name: "New skill", exact: true });
  await form.getByRole("textbox", { name: "Slug", exact: true }).fill(slug);
  await form.getByRole("textbox", { name: "SKILL.md", exact: true }).fill(`---\nname: ${slug}\ndescription: Draft release notes.\nlicense: MIT\nallowed-tools: Bash\n---\nUse a short bulleted list.\n`);
  await form.getByRole("button", { name: "Create skill", exact: true }).click();
  await expect(page.getByRole("status", { name: "Skill warnings" })).toContainText("allowed-tools was removed");
  await expect(page.getByRole("list", { name: "Skill library" }).getByRole("button", { name: slug, exact: true })).toBeVisible();

  await page.goto("/");
  await createBot(page);
  const panel = await botSkills(page);
  await expect(panel.getByRole("note")).toContainText("Slack or Microsoft Teams");
  const row = panel.getByRole("listitem").filter({ hasText: slug });
  await row.getByRole("button", { name: "Enable", exact: true }).click();
  await expect(row.getByText("Pinned at r1")).toBeVisible();
  await expect(row.getByRole("button", { name: "Disable", exact: true })).toBeVisible();
  await chat(page).getByRole("button", { name: "Close panel", exact: true }).click();
  await sendMessage(page, CHECK_SKILL_PLUGIN_TURN);
  await expect(chat(page).getByText(`${SKILL_PLUGIN_LOADED} Skill allowlist: ownbot:${slug}.`, { exact: true })).toBeVisible();
  await expectReady(page);

  await botSkills(page);
  await row.getByRole("button", { name: "Disable", exact: true }).click();
  await expect(row.getByRole("button", { name: "Enable", exact: true })).toBeVisible();
  await chat(page).getByRole("button", { name: "Close panel", exact: true }).click();
  await sendMessage(page, CHECK_SKILL_PLUGIN_TURN);
  await expect(chat(page).getByText(`${SKILL_PLUGIN_ABSENT} Skill allowlist: empty.`, { exact: true })).toBeVisible();
});

test("imports a ZIP after preview and enables the saved revision", async ({ page }) => {
  const slug = `imported-${randomUUID().slice(0, 8)}`;
  const zip = storedZip({
    [`${slug}/SKILL.md`]: `---\nname: ${slug}\ndescription: Summarize a release.\nlicense: MIT\nallowed-tools: Bash Read\n---\nList shipped fixes.\n`,
    [`${slug}/references/guide.txt`]: "Use release dates.\n",
  });
  await page.goto("/settings");
  await page.getByRole("link", { name: "Skills", exact: true }).click();
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const form = page.getByRole("form", { name: "Import skill" });
  await form.getByLabel("Upload ZIP").setInputFiles({ name: "release.zip", mimeType: "application/zip", buffer: zip });
  await form.getByRole("button", { name: "Preview import" }).click();
  const preview = form.getByRole("region", { name: "Skill import preview" });
  await expect(preview.getByText("Summarize a release.", { exact: true })).toBeVisible();
  await expect(preview.getByRole("status", { name: "Skill warnings" })).toContainText("allowed-tools was removed");
  await expect(preview.getByLabel("SKILL.md", { exact: true })).toContainText("license: MIT");
  await expect(preview.getByLabel("SKILL.md", { exact: true })).not.toContainText("allowed-tools:");
  await expect(preview.getByRole("list", { name: "Skill files" })).toContainText("references/guide.txt · 19 bytes");
  const library = page.getByRole("list", { name: "Skill library" });
  await expect(library.getByRole("button", { name: slug, exact: true })).toHaveCount(0);
  await form.getByRole("button", { name: "Save skill" }).click();
  await expect(page.getByRole("status", { name: "Skill warnings" })).toContainText("allowed-tools was removed");
  await expect(library.getByRole("button", { name: slug, exact: true })).toBeVisible();
  await page.goto("/");
  await createBot(page);
  const panel = await botSkills(page);
  const row = panel.getByRole("listitem").filter({ hasText: slug });
  await row.getByRole("button", { name: "Enable", exact: true }).click();
  await expect(row.getByText("Pinned at r1")).toBeVisible();
  await expect(row.getByRole("button", { name: "Disable", exact: true })).toBeVisible();
});

test("a bot's create_skill approval shows its proposal and saves and pins it after Allow", async ({ page }) => {
  const slug = `fixture-skill-${randomUUID().slice(0, 8)}`;
  await page.goto("/");
  await createBot(page);
  await expectReady(page);
  await sendMessage(page, `Create fixture skill ${slug}.`);
  const card = chat(page).locator("section").filter({ has: page.getByRole("heading", { name: "Needs you", exact: true }) });
  await expect(card.getByText("create_skill", { exact: true })).toBeVisible();
  await expect(card.getByText(slug, { exact: true })).toBeVisible();
  await expect(card.getByText("Summarize a project update.", { exact: true })).toBeVisible();
  await expect(card.getByLabel("SKILL.md")).toContainText("List decisions with one owner each.");
  await expect(card.getByRole("list", { name: "Skill files" })).toContainText("examples/update.txt");
  await card.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(chat(page).getByText("I saved and enabled the skill.", { exact: true })).toBeVisible();
  const panel = await botSkills(page);
  const row = panel.getByRole("listitem").filter({ hasText: slug });
  await expect(row.getByRole("button", { name: "Disable", exact: true })).toBeVisible();
  await expect(row.getByText("Pinned at r1")).toBeVisible();
  await panel.getByRole("link", { name: "Manage skill library" }).click();
  await expect(page.getByRole("list", { name: "Skill library" }).getByRole("button", { name: slug, exact: true })).toBeVisible();
});
