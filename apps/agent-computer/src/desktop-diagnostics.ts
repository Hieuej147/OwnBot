import { z } from "zod";

export const STDERR_TAIL_BYTES = 2 * 1024;
export const desktopMonitorLine = z.union([
  z.object({ view: z.string().uuid(), control: z.string().uuid() }),
  z.object({ browserExit: z.object({
    code: z.number().int().nullable(),
    signal: z.string().regex(/^SIG[A-Z0-9]+$/).nullable(),
    stderrTail: z.string().max(STDERR_TAIL_BYTES),
  }) }),
]);

export type BrowserExit = Extract<z.infer<typeof desktopMonitorLine>, { browserExit: unknown }>["browserExit"];

// Chromium can print page-supplied console messages and URLs. Only native diagnostic
// locations and fixed crash messages are safe to forward into the computer log.
export function chromiumDiagnosticTail(bytes: Buffer): string {
  const messages = [
    "Out of memory", "No space left on device", "Bus error", "Segmentation fault",
    "Received signal", "Check failed", "The profile appears to be in use",
  ];
  return bytes.toString("utf8").split("\n").flatMap((line) => {
    if (line === "browser profile scan timed out" ||
        line === "no browser found: install chromium, google-chrome or brave-browser") return [line];
    const native = /^\[\d+:\d+:[\d/.]+:(WARNING|ERROR|FATAL):([\w/.-]{1,120})(?:\((\d{1,6})\)|:(\d{1,6}))\]\s*(.*)$/.exec(line);
    if (!native || /(?:^|\/)console(?:\.cc)?$/i.test(native[2]!)) return [];
    const [, severity, source, parenLine, colonLine, message] = native;
    const reason = messages.find((value) => message?.startsWith(value));
    return [`${severity}:${source}:${parenLine ?? colonLine}${reason ? ` ${reason}` : ""}`];
  }).join("\n").slice(-STDERR_TAIL_BYTES);
}
