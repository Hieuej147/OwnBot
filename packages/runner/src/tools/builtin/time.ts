import { z } from "zod";
import { defineTool } from "../define-tool.ts";

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const getCurrentTime = defineTool({
  surfaces: ["chat", "task", "routine", "group"],
  area: "time",
  name: "get_current_time",
  description:
    "Get the current date and time. Optionally pass an IANA time zone (for example Asia/Ho_Chi_Minh); the default is UTC.",
  inputSchema: z
    .object({
timeZone: z.string().max(64).refine(isTimeZone, "not an IANA time zone").optional().describe("IANA time zone such as Asia/Ho_Chi_Minh. Defaults to UTC."),
    })
    .strict(),
  intent: "read",
  describe: () => ({}),
  async execute(args, permit, context) {
    context.redeem(permit);
    const timeZone = args.timeZone ?? "UTC";
    const now = context.now();
    return {
      iso: now.toISOString(),
      timeZone,
      local: new Intl.DateTimeFormat("en-US", { timeZone, dateStyle: "full", timeStyle: "long" }).format(now),
    };
  },
});
