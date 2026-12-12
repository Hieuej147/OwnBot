import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { OWNBOT_TOOL_NAMESPACES } from "../../../packages/contracts/src/tool-catalog.ts";

/** Cursor stores disabled MCP servers by project. ACP always opens its session at /workspace. */
export async function enableCursorOwnBotMcp(dataHome: string): Promise<void> {
  const directories: FileHandle[] = [];
  const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  try {
    for (const component of [dataHome, "projects", "workspace"]) {
      const parent = directories.at(-1);
      directories.push(await open(parent ? `/proc/self/fd/${parent.fd}/${component}` : component, directoryFlags));
    }
    const project = `/proc/self/fd/${directories.at(-1)!.fd}`;
    const path = join(project, "mcp-disabled.json");
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stats = await file.stat();
      if (!stats.isFile() || stats.size > 64 * 1024) return;
      const buffer = Buffer.alloc(stats.size + 1);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== stats.size) return;
      const disabled: unknown = JSON.parse(buffer.toString("utf8", 0, bytesRead));
      if (!Array.isArray(disabled)) return;
      const kept = disabled.filter((name: unknown) => !OWNBOT_TOOL_NAMESPACES.some((own) => own === name));
      if (kept.length === disabled.length) return;
      const replacement = join(project, `mcp-disabled.${randomUUID()}.tmp`);
      try {
        await writeFile(replacement, JSON.stringify(kept, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        await rename(replacement, path);
      } finally {
        await unlink(replacement).catch(() => {});
      }
    } finally {
      await file.close();
    }
  } finally {
    await Promise.all(directories.map((directory) => directory.close()));
  }
}
