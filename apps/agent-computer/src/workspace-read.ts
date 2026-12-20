import { WORKSPACE_PREVIEW_MAX_BYTES } from "../../../packages/contracts/src/sandbox-owner.ts";
import { closeSync, constants, openSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { SANDBOX_WORKSPACE } from "../../../packages/contracts/src/sandbox.ts";
import { loadGuard } from "./guard.ts";
import { createWorkspace, WorkspaceError } from "./workspace.ts";

// The supervisor runs this helper with only the selected workspace mounted, read-only.
try {
  const [, , operation, path] = process.argv;
  if ((operation !== "list" && operation !== "preview") || path === undefined) throw new Error("Invalid workspace read");
  const guard = loadGuard();
  const root = openSync(SANDBOX_WORKSPACE, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const workspace = createWorkspace(guard, root);
    if (operation === "list") process.stdout.write(JSON.stringify(workspace.list(path, false)));
    else {
      const { stream } = workspace.download(path, WORKSPACE_PREVIEW_MAX_BYTES);
      if (stream) await pipeline(stream, process.stdout);
    }
  } finally {
    closeSync(root);
  }
} catch (error) {
  if (error instanceof WorkspaceError && error.code === "too_large") process.exitCode = 3;
  else if (error instanceof WorkspaceError && error.code !== "failed") process.exitCode = 2;
  else process.exitCode = 1;
}
