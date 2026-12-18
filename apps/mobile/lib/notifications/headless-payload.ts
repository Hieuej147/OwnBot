import { AndroidHeadlessPushDataSchema, type MobilePushKind } from "@ownbot/contracts";

export function parseAndroidHeadlessPush(payload: unknown) {
  if (!payload || typeof payload !== "object" || !("notification" in payload) || payload.notification !== null || !("data" in payload)) return;
  const data = payload.data;
  if (!data || typeof data !== "object" || !("dataString" in data) || typeof data.dataString !== "string") return;
  try {
    return AndroidHeadlessPushDataSchema.safeParse(JSON.parse(data.dataString)).data;
  } catch {
    return undefined;
  }
}

export function genericPushBody(kind: MobilePushKind, taskStatus?: "ready_for_review" | "failed") {
  if (kind === "task_review") return taskStatus === "failed" ? "A task run failed" : "A task is ready for review";
  if (kind === "waiting") return "A bot needs your answer";
  if (kind === "routine") return "A bot routine ended";
  return "There is an update in your chat";
}
