import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { enableCursorOwnBotMcp } from "./cursor-mcp.ts";

test("Cursor enables both OwnBot servers and keeps other servers disabled", async () => {
  const home = await mkdtemp(join(tmpdir(), "ownbot-cursor-"));
  try {
    const project = join(home, "projects", "workspace");
    await mkdir(project, { recursive: true });
    const settings = join(project, "mcp-disabled.json");
    await writeFile(settings, JSON.stringify(["ownbot_browser", "external", "ownbot"]));
    await enableCursorOwnBotMcp(home);
    await enableCursorOwnBotMcp(home);
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual(["external"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Cursor enablement refuses a redirected project directory", async () => {
  const home = await mkdtemp(join(tmpdir(), "ownbot-cursor-"));
  try {
    const projects = join(home, "projects");
    await mkdir(projects);
    const settings = join(home, "mcp-disabled.json");
    await writeFile(settings, '["ownbot"]');
    await symlink(home, join(projects, "workspace"));
    await expect(enableCursorOwnBotMcp(home)).rejects.toThrow();
    expect(await readFile(settings, "utf8")).toBe('["ownbot"]');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
