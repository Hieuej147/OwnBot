import { FILE_PREVIEW_PDF_BYTES, FILE_PREVIEW_SIZE_HEADER, FILE_PREVIEW_TEXT_BYTES, FILE_PREVIEW_TYPE_HEADER, FilePreviewHeadersSchema } from "@ownbot/contracts";
import { expect, test, vi } from "vitest";
import { filePreviewResponse } from "./file-preview.ts";

function file(bytes: Uint8Array, name: string, size = bytes.length) {
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(bytes), cancel });
  return { cancel, response: filePreviewResponse(stream, name, size, "attachment") };
}

function headers(response: Response) {
  return FilePreviewHeadersSchema.parse({
    type: response.headers.get(FILE_PREVIEW_TYPE_HEADER),
    sizeBytes: response.headers.get(FILE_PREVIEW_SIZE_HEADER),
    bodyBytes: response.headers.get("content-length"),
  });
}

test.each([
  ["89504e470d0a1a0a", "image/png"], ["ffd8ff", "image/jpeg"],
  ["474946383961", "image/gif"], ["524946460000000057454250", "image/webp"],
  ["524946460000000057415645", "audio/wav"], ["4f676753", "audio/ogg"], ["4944330400", "audio/mpeg"],
  ["000000186674797069736f6d", "video/mp4"], ["00000018667479704d344120", "audio/mp4"],
  ["255044462d312e37", "application/pdf"],
])("detects %s as %s by signature with a misleading name", async (hex, mime) => {
  const bytes = Buffer.from(hex, "hex");
  const response = await file(bytes, "report.md").response;
  expect(headers(response)).toEqual({ type: mime, sizeBytes: bytes.length, bodyBytes: bytes.length });
  expect(response.headers.get("content-type")).toBe(mime);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
});

test.each([
  ["notes.md", "# Goals", "text/markdown"],
  ["data.csv", "a,b\r\nc,d", "text/csv"],
  ["data.tsv", "a\tb\r\nc\td", "text/tab-separated-values"],
  ["config.json", '{"mode":"on"}', "text/plain"],
  ["script.ts", "export const delay = 0;", "text/plain"],
  ["page.html", "<script>hello()</script>", "text/plain"],
  ["image.svg", '<html><script>hello()</script></html>', "text/plain"],
  ["image.md", '<?xml version="1.0"?><svg onload="hello()"></svg>', "text/plain"],
  ["page.csv", "<!doctype html><html><body>Test</body></html>", "text/plain"],
])("returns checked UTF-8 for %s with safe response headers", async (name, source, type) => {
  const response = await file(Buffer.from(source), name).response;
  expect(headers(response).type).toBe(type);
  expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(response.headers.get("content-disposition")).toBe("attachment");
  expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await response.text()).toBe(source);
});

test.each([
  ["book.XLSX", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["book.xlsm", "application/vnd.ms-excel.sheet.macroEnabled.12"],
  ["letter.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["slides.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
])("streams a ZIP named %s with its Office MIME type", async (name, mime) => {
  const bytes = Buffer.alloc(FILE_PREVIEW_TEXT_BYTES + 5);
  bytes.set([0x50, 0x4b, 0x03, 0x04]);
  const response = await file(bytes, name).response;
  expect(headers(response)).toEqual({ type: mime, sizeBytes: bytes.length, bodyBytes: bytes.length });
  expect(response.headers.get("content-type")).toBe(mime);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  expect(headers(await file(Buffer.from("plain text"), name).response).type).toBe("text/plain");
});

test.each(['<svg onload="hello()"></svg>', '\uFEFF<?xml version="1.0"?>\n<!-- Drawing --><svg/>'])(
  "serves SVG image bytes with the download and security headers", async (source) => {
    const bytes = Buffer.from(source);
    const response = await file(bytes, "drawing.SVG").response;
    expect(headers(response)).toEqual({ type: "image/svg+xml", sizeBytes: bytes.length, bodyBytes: bytes.length });
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("content-disposition")).toBe("attachment");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  },
);

test.each([
  ["large.xlsx", "PK\x03\x04"], ["large.svg", "<svg>"],
])("cancels an oversized %s preview before streaming", async (name, signature) => {
  const size = 16 * 1024 * 1024 + 1;
  const preview = file(Buffer.from(signature.padEnd(FILE_PREVIEW_TEXT_BYTES)), name, size);
  const response = await preview.response;
  expect(headers(response)).toEqual({ type: "too_large", sizeBytes: size, bodyBytes: 0 });
  expect(preview.cancel).toHaveBeenCalledOnce();
});

test("rejects binary disguised as text and cancels the stream", async () => {
  const binary = file(Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 0xff), "file.csv");
  const response = await binary.response;
  expect(headers(response)).toEqual({ type: "unsupported", sizeBytes: 5, bodyBytes: 0 });
  expect(response.headers.get("content-disposition")).toBe("attachment");
  expect(response.body).toBeNull();
  expect(binary.cancel).toHaveBeenCalledOnce();
});

test("caps text bytes even through a multibyte character and rejects oversized PDFs without reading the rest", async () => {
  const bytes = Buffer.from("a".repeat(FILE_PREVIEW_TEXT_BYTES - 1) + "é tail");
  const text = file(bytes, "report.txt");
  const response = await text.response;
  expect(headers(response)).toEqual({ type: "text/plain", sizeBytes: bytes.length, bodyBytes: FILE_PREVIEW_TEXT_BYTES });
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes.subarray(0, FILE_PREVIEW_TEXT_BYTES));
  expect(text.cancel).toHaveBeenCalledOnce();

  const pdf = file(Buffer.from("%PDF-1.7".padEnd(FILE_PREVIEW_TEXT_BYTES)), "large.pdf", FILE_PREVIEW_PDF_BYTES + 1);
  const rejected = await pdf.response;
  expect(headers(rejected)).toEqual({ type: "too_large", sizeBytes: FILE_PREVIEW_PDF_BYTES + 1, bodyBytes: 0 });
  expect(pdf.cancel).toHaveBeenCalledOnce();
});

test("streams media with the prefix and unread bytes in order", async () => {
  const bytes = Buffer.alloc(FILE_PREVIEW_TEXT_BYTES + 4, 0xf0);
  bytes.set(Buffer.from("%PDF-1.7"));
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(bytes.subarray(0, 3));
    controller.enqueue(bytes.subarray(3, bytes.length - 1));
    controller.enqueue(bytes.subarray(bytes.length - 1));
    controller.close();
  } });
  const response = await filePreviewResponse(stream, "report.pdf", bytes.length, "attachment");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
});
