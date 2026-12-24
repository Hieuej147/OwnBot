import {
  FILE_PREVIEW_MEDIA_TYPES, FILE_PREVIEW_OFFICE_TYPES, FILE_PREVIEW_SIZE_HEADER,
  FILE_PREVIEW_TEXT_BYTES, FILE_PREVIEW_TYPE_HEADER, filePreviewMediaLimit, isFilePreviewTextType,
} from "@ownbot/contracts";
import { matchesArtifactSignature } from "@ownbot/db";

export const fileContentSafetyHeaders = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
};

function sniffMedia(prefix: Uint8Array) {
  const head = prefix.subarray(0, 16);
  return FILE_PREVIEW_MEDIA_TYPES.find((type) => {
    if (!matchesArtifactSignature(type, head)) return false;
    // Both MP4 types use the same container. M4A brands have a dedicated audio type.
    if (type === "audio/mp4") return Buffer.from(head.subarray(8, 12)).toString("ascii") === "M4A ";
    return true;
  });
}

function sniffOffice(prefix: Uint8Array, name: string) {
  if (prefix[0] !== 0x50 || prefix[1] !== 0x4b || prefix[2] !== 0x03 || prefix[3] !== 0x04) return;
  const extension = /\.(xlsx|xlsm|docx|pptx)$/i.exec(name)?.[1]?.toLowerCase();
  if (extension) return FILE_PREVIEW_OFFICE_TYPES[extension as keyof typeof FILE_PREVIEW_OFFICE_TYPES];
}

function sniffText(prefix: Uint8Array, partial: boolean, name: string) {
  let text: string;
  try {
    // A byte limit can cut a multibyte character. Validate the complete characters we have.
    text = new TextDecoder("utf-8", { fatal: true }).decode(prefix, { stream: partial });
  } catch {
    return "unsupported";
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text)) return "unsupported";

  const start = text.trimStart().replace(/^(?:<!--[\s\S]*?-->\s*)+/u, "");
  if (/\.svg$/i.test(name) && /^(?:<\?xml\s[^?]*\?>\s*(?:<!--[\s\S]*?-->\s*)*)?<svg[\s/>]/.test(start)) return "image/svg+xml";
  if (/^<(?:\?xml\b|!doctype\s+(?:html|svg)\b|(?:html|head|body|svg)[\s/>])/i.test(start)) return "text/plain";
  if (/\.(?:md|markdown)$/i.test(name)) return "text/markdown";
  if (/\.csv$/i.test(name)) return "text/csv";
  if (/\.tsv$/i.test(name)) return "text/tab-separated-values";
  return "text/plain";
}

/** Preview uses the opened file stream, including its sniffed prefix, without reopening mutable workspace paths. */
export async function filePreviewResponse(
  stream: ReadableStream<Uint8Array>, name: string, sizeBytes: number, disposition: string,
): Promise<Response> {
  const reader = stream.getReader();
  const prefix = new Uint8Array(Math.min(sizeBytes, FILE_PREVIEW_TEXT_BYTES));
  let filled = 0;
  let remainder: Uint8Array | undefined;
  const respond = (type: string, body: ConstructorParameters<typeof Response>[0], bodyBytes: number, contentType = "application/octet-stream") =>
    new Response(body, { headers: {
      ...fileContentSafetyHeaders,
      "content-type": contentType,
      "content-disposition": disposition,
      "content-length": String(bodyBytes),
      "cache-control": "private, no-store, no-transform",
      [FILE_PREVIEW_TYPE_HEADER]: type,
      [FILE_PREVIEW_SIZE_HEADER]: String(sizeBytes),
    } });

  try {
    while (filled < prefix.length) {
      const { done, value } = await reader.read();
      if (done) throw new Error("File ended while reading the preview");
      if (value.byteLength > sizeBytes - filled) throw new Error("File exceeded its declared size");
      const count = Math.min(value.byteLength, prefix.length - filled);
      prefix.set(value.subarray(0, count), filled);
      filled += count;
      if (count < value.byteLength) remainder = value.subarray(count);
    }

    const type = sniffMedia(prefix) ?? sniffOffice(prefix, name) ?? sniffText(prefix, sizeBytes > prefix.length, name);
    if (type === "unsupported" || isFilePreviewTextType(type)) {
      await reader.cancel();
      return type === "unsupported" ? respond(type, null, 0) : respond(type, prefix, prefix.length, "text/plain; charset=utf-8");
    }
    if (sizeBytes <= filePreviewMediaLimit(type)) {
      return respond(type, replayMedia(reader, prefix, remainder, sizeBytes), sizeBytes, type);
    }
    await reader.cancel();
    return respond("too_large", null, 0);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
}

function replayMedia(reader: ReadableStreamDefaultReader<Uint8Array>, prefix: Uint8Array, remainder: Uint8Array | undefined, size: number) {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        let chunk: Uint8Array | undefined;
        if (sent === 0) chunk = prefix;
        else if (remainder) {
          chunk = remainder;
          remainder = undefined;
        } else chunk = (await reader.read()).value;

        if (!chunk || chunk.byteLength > size - sent) throw new Error("File size changed while streaming the preview");
        controller.enqueue(chunk);
        sent += chunk.byteLength;
        if (sent === size) {
          controller.close();
          await reader.cancel();
        }
      } catch (error) {
        controller.error(error);
        await reader.cancel().catch(() => {});
      }
    },
    cancel: (reason: unknown) => reader.cancel(reason),
  });
}
