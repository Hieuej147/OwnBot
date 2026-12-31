import { randomBytes } from "node:crypto";
import { TOOL_RESULT_MAX_BYTES } from "@ownbot/contracts";

export const READ_TOOL_RESULT_TOOL = "read_tool_result";
export const TOOL_RESULT_UNAVAILABLE = "That tool result is unavailable in this run.";
export const TOOL_RESULT_BAD_OFFSET = "Invalid offset. Use nextOffset from the previous page or omit offset to start again.";

/** Kept text of one result and of one run; over either limit the result keeps only its visible head. */
const RESULT_MAX_BYTES = 64 * 1024 * 1024;
const RUN_MAX_BYTES = 128 * 1024 * 1024;
/**
 * One encoded page. Well under the stored result limit, so a page is shown whole in chat and never
 * shortened again, and small enough that provider harnesses pass it inline instead of saving it to a file.
 */
export const TOOL_RESULT_PAGE_MAX_BYTES = Math.min(32 * 1024, TOOL_RESULT_MAX_BYTES - 1024);

export function toolResultRecoveryNotice(id: string): string {
  return `[OwnBot shortened this result. Read it with ${READ_TOOL_RESULT_TOOL}, id "${id}", and follow nextOffset.]`;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** `text` cut to at most `length` UTF-16 units without splitting a surrogate pair. */
function sliceWellFormed(text: string, length: number): string {
  const end = length > 0 && length < text.length && isHighSurrogate(text.charCodeAt(length - 1)) ? length - 1 : length;
  return text.slice(0, end);
}

function atBoundary(text: string, offset: number): boolean {
  return offset === 0 || !(isLowSurrogate(text.charCodeAt(offset)) && isHighSurrogate(text.charCodeAt(offset - 1)));
}

export interface ToolResultPage {
  untrusted: true;
  text: string;
  offset: number;
  nextOffset?: number;
}

/** The longest page from `offset` whose JSON fits `size` bytes. */
function page(text: string, offset: number, size: number): ToolResultPage {
  const encode = (length: number): ToolResultPage => {
    const part = sliceWellFormed(text.slice(offset), length);
    const next = offset + part.length;
    return { untrusted: true, text: part, offset, ...(next < text.length ? { nextOffset: next } : {}) };
  };
  let low = 0;
  let high = Math.min(size, text.length - offset);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(encode(middle)), "utf8") <= size) low = middle;
    else high = middle - 1;
  }
  return encode(low);
}

/**
 * The shortened tool results of one run execution, read back in pages with read_tool_result. Each run
 * has its own store, so another run or person never reads it, and the text is gone when the run ends.
 * Text is kept as the run's tool result was sent: already masked for secrets.
 */
export class ToolResultRecovery {
  private readonly results = new Map<string, string>();
  private bytes = 0;

  /** Keeps `text` and returns the notice that leads its shortened copy; undefined over the limits. */
  keep(text: string): string | undefined {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > RESULT_MAX_BYTES || this.bytes + bytes > RUN_MAX_BYTES) return undefined;
    const id = randomBytes(9).toString("base64url");
    this.results.set(id, text);
    this.bytes += bytes;
    return toolResultRecoveryNotice(id);
  }

  read({ id, offset = 0 }: { id: string; offset?: number | undefined }): ToolResultPage | { error: string } {
    const text = this.results.get(id);
    if (text === undefined) return { error: TOOL_RESULT_UNAVAILABLE };
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= text.length || !atBoundary(text, offset)) {
      return { error: TOOL_RESULT_BAD_OFFSET };
    }
    return page(text, offset, TOOL_RESULT_PAGE_MAX_BYTES);
  }
}
