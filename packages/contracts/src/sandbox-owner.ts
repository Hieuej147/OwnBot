import { z } from "zod";
import { FileEntrySchema, ListResponseSchema, SANDBOX_LIST_MAX_ENTRIES, SandboxPathSchema } from "./sandbox.ts";

export const WORKSPACE_PREVIEW_MAX_BYTES = 25_000_000;
export const MOBILE_WORKSPACE_DOWNLOAD_MAX_BYTES = 25_000_000;
export const OwnerFilePathSchema = z.object({ path: SandboxPathSchema }).strict();
export const OwnerUploadPathSchema = SandboxPathSchema.refine((path) => {
  const name = path.split("/").at(-1);
  return Boolean(name && name !== "." && !/[\p{Cc}]/u.test(path));
});
export const SCREEN_CAPABILITY_HEADER = "x-ownbot-screen-capability";
export const OWNER_UPLOAD_SIZE_HEADER = "x-ownbot-upload-size";
export const SCREENSHOT_MAX_BYTES = 44 * 1024;

export function ownerUploadSize(header: string | string[] | undefined | null): number | null {
  const bytes = typeof header === "string" && /^\d+$/.test(header) ? Number(header) : NaN;
  return Number.isSafeInteger(bytes) ? bytes : null;
}
export const OwnerFileListSchema = ListResponseSchema.extend({
  entries: FileEntrySchema.extend({
    path: SandboxPathSchema.refine((name) => name !== "." && !name.includes("/")),
  }).array().max(SANDBOX_LIST_MAX_ENTRIES),
});

export const TERMINAL_SESSION_MS = 30 * 60_000;
export const TERMINAL_MAX_INPUT_BYTES = 16 * 1024;
export const TerminalSessionSchema = z.object({ url: z.string().url() }).strict();

// Browser messages are binary: 0 followed by UTF-8 input, or 1 followed by columns and rows (u16 BE).
