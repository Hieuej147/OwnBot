import { formatRecord } from "./console-sink.ts";
import { createLogger, setLogger } from "./logger.ts";
import type { LogRecord, LogSink } from "./types.ts";

/** A sink that keeps its records (tests). */
export function createMemorySink(): LogSink & { readonly records: LogRecord[] } {
  const records: LogRecord[] = [];
  return { records, write: (record) => void records.push(record) };
}

/** What the server logged while a capture was on (tests: no spying on the global console). */
export interface LogCapture {
  /** Each event logged, in order: its fields as the sinks got them, redacted. */
  readonly events: Array<Record<string, unknown>>;
  /** Each record logged, with its level and context. */
  readonly records: LogRecord[];
  /** Everything written, as the console sink would print it (sentinel checks). */
  output(): string;
  restore(): void;
}

/** Records the server's log in a memory sink, nothing printed, until restore(). */
export function captureLogs(): LogCapture {
  const sink = createMemorySink();
  const restore = setLogger(createLogger({ sink }));
  return {
    get events() {
      return sink.records.map((record) => ({ ...record.entry }));
    },
    records: sink.records,
    output: () => sink.records.map(formatRecord).join("\n"),
    restore,
  };
}
