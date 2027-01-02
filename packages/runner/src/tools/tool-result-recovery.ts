import { randomBytes } from "node:crypto";
import { TOOL_RESULT_MAX_BYTES } from "@ownbot/contracts";

export const READ_TOOL_RESULT_TOOL = "read_tool_result";
export const TOOL_RESULT_UNAVAILABLE = "That tool result is unavailable in this run.";
export const TOOL_RESULT_BAD_OFFSET = "Invalid offset. Use nextOffset from the previous page or omit offset to start again.";

const MIB = 1024 * 1024;

/**
 * How much shortened text is kept for read_tool_result, in bytes: one result, one run, and every run
 * of this process together. Agents rarely read past the first pages; the process
 * budget bounds memory however many runs execute at once. Nothing is written to disk.
 */
export interface ToolResultRetention {
  resultMaxBytes: number;
  runMaxBytes: number;
  processMaxBytes: number;
}

function byteSetting(source: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = source[name]?.trim();
  if (!raw) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be an integer >= 1, got "${raw}"`);
  return value;
}

/**
 * TOOL_RESULT_KEEP_MAX_BYTES (16 MiB), TOOL_RESULT_RUN_MAX_BYTES (32 MiB), TOOL_RESULT_PROCESS_MAX_BYTES (256 MiB).
 * A CLI receives results up to the relay limit (about 8 MiB) whole, so only larger ones are kept for it:
 * the result limit must stay above that for a CLI to read the rest.
 */
export function parseToolResultRetention(source: Record<string, string | undefined>): ToolResultRetention {
  const retention = {
    resultMaxBytes: byteSetting(source, "TOOL_RESULT_KEEP_MAX_BYTES", 16 * MIB),
    runMaxBytes: byteSetting(source, "TOOL_RESULT_RUN_MAX_BYTES", 32 * MIB),
    processMaxBytes: byteSetting(source, "TOOL_RESULT_PROCESS_MAX_BYTES", 256 * MIB),
  };
  if (retention.resultMaxBytes > retention.runMaxBytes || retention.runMaxBytes > retention.processMaxBytes) {
    throw new Error("TOOL_RESULT_KEEP_MAX_BYTES <= TOOL_RESULT_RUN_MAX_BYTES <= TOOL_RESULT_PROCESS_MAX_BYTES is required");
  }
  return retention;
}

interface KeptResult {
  readonly owner: WeakRef<ToolResultRecovery>;
  readonly bytes: number;
  drop(): void;
}

/**
 * The kept text of every run in this process, oldest first. Over the limit it drops the oldest results
 * of other runs, then the run's own. Results of a run that ended (no longer reachable) go first.
 */
export class ToolResultBudget {
  private readonly kept = new Set<KeptResult>();
  private used = 0;

  constructor(readonly maxBytes: number) {}

  get usedBytes(): number {
    return this.used;
  }

  /** Makes room for `result` and records it; false when it cannot fit at all. */
  admit(result: KeptResult): boolean {
    if (result.bytes > this.maxBytes) return false;
    const owner = result.owner.deref();
    for (const entry of this.kept) if (!entry.owner.deref()) this.remove(entry);
    const entries = [...this.kept];
    const victims = [...entries.filter((entry) => entry.owner.deref() !== owner), ...entries.filter((entry) => entry.owner.deref() === owner)];
    for (const entry of victims) {
      if (this.used + result.bytes <= this.maxBytes) break;
      this.remove(entry);
    }
    this.kept.add(result);
    this.used += result.bytes;
    return true;
  }

  private remove(entry: KeptResult) {
    if (!this.kept.delete(entry)) return;
    this.used -= entry.bytes;
    entry.drop();
  }
}

let processRetention: { retention: ToolResultRetention; budget: ToolResultBudget } | undefined;

/** Read from the environment once, at the first run that shortens a result. */
function shared() {
  if (!processRetention) {
    const retention = parseToolResultRetention(process.env);
    processRetention = { retention, budget: new ToolResultBudget(retention.processMaxBytes) };
  }
  return processRetention;
}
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
  private readonly self = new WeakRef(this);
  private readonly limits: Pick<ToolResultRetention, "resultMaxBytes" | "runMaxBytes">;
  private readonly budget: ToolResultBudget;

  constructor(limits?: Pick<ToolResultRetention, "resultMaxBytes" | "runMaxBytes">, budget?: ToolResultBudget) {
    this.limits = limits ?? shared().retention;
    this.budget = budget ?? shared().budget;
  }

  /** Keeps `text` and returns the notice that leads its shortened copy; undefined over the limits. */
  keep(text: string): string | undefined {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > this.limits.resultMaxBytes || this.bytes + bytes > this.limits.runMaxBytes) return undefined;
    const id = randomBytes(9).toString("base64url");
    // The budget may drop this result later to make room for another run; a read then finds nothing.
    // Only weak references: the budget never keeps an ended run or its text alive.
    const self = this.self;
    const admitted = this.budget.admit({ owner: self, bytes, drop: () => self.deref()?.forget(id, bytes) });
    if (!admitted) return undefined;
    this.results.set(id, text);
    this.bytes += bytes;
    return toolResultRecoveryNotice(id);
  }

  private forget(id: string, bytes: number) {
    if (this.results.delete(id)) this.bytes -= bytes;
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
