import type { LogLevel, LogRecord, LogSink } from "./types.ts";

/** A record as one JSON line: its event, level and context (correlationId), then the event's fields. */
export function formatRecord(record: LogRecord): string {
  const { event, ...fields } = record.entry;
  return JSON.stringify({ event, level: record.level, ...record.context, ...fields });
}

/** ANSI colours by level: errors red, warnings yellow, info cyan, debug grey. */
const LEVEL_COLORS: Readonly<Record<LogLevel, string>> = { error: "31", warn: "33", info: "36", debug: "90" };

/**
 * The line in its level's colour, the whole line so it stays one JSON value once the codes are stripped.
 * Only for a person reading a terminal: a file or a log collector gets plain JSON (consoleColor).
 */
export function colorize(line: string, level: LogLevel): string {
  return `\u001b[${LEVEL_COLORS[level]}m${line}\u001b[0m`;
}

/**
 * Whether the console sink colours its lines: LOG_COLOR=on|off decides; unset, only when stdout is a
 * terminal, so piped and collected logs stay plain JSON.
 */
export function consoleColor(env: Record<string, string | undefined> = process.env, isTty = process.stdout.isTTY === true): boolean {
  const setting = env.LOG_COLOR?.trim().toLowerCase();
  if (setting === "on") return true;
  if (setting === "off") return false;
  return isTty;
}

/** The default sink: one JSON line per record, errors on stderr (console.error), warnings via console.warn. */
export function createConsoleSink(options: { color?: boolean } = {}): LogSink {
  const color = options.color ?? false;
  return {
    write(record) {
      const plain = formatRecord(record);
      const line = color ? colorize(plain, record.level) : plain;
      if (record.level === "error") console.error(line);
      else if (record.level === "warn") console.warn(line);
      else console.log(line);
    },
  };
}
