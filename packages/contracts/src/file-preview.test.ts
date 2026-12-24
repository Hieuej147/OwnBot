import { expect, test } from "vitest";
import { FILE_PREVIEW_MEDIA_BYTES, FILE_PREVIEW_OFFICE_BYTES, FILE_PREVIEW_OFFICE_TYPES, FilePreviewHeadersSchema } from "./file-preview.ts";

test.each([
  ...Object.values(FILE_PREVIEW_OFFICE_TYPES).map((type) => ({ type, limit: FILE_PREVIEW_OFFICE_BYTES })),
  { type: "image/svg+xml", limit: FILE_PREVIEW_MEDIA_BYTES },
])("validates complete, capped preview bodies for $type", ({ type, limit }) => {
  const parse = (sizeBytes: number, bodyBytes: number) =>
    FilePreviewHeadersSchema.safeParse({ type, sizeBytes: String(sizeBytes), bodyBytes: String(bodyBytes) });
  expect(parse(limit, limit).success).toBe(true);
  expect(parse(limit, limit - 1).success).toBe(false);
  expect(parse(limit + 1, limit + 1).success).toBe(false);
  expect(parse(0, 0).success).toBe(false);
});
