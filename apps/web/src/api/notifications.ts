import { NotificationListSchema, WorkerStatusSchema } from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";
export async function listNotifications(botId?: string, cursor?: string) {
  const path = botId ? `/api/bots/${encodeURIComponent(botId)}/notifications` : "/api/notifications";
  return NotificationListSchema.parse(await apiJson<unknown>(`${path}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`));
}
export async function markNotification(id: string, read: boolean) { await apiNoContent(`/api/notifications/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ read }) }); }
export async function listRoutineCompletions() {
  return NotificationListSchema.parse(await apiJson<unknown>("/api/notifications?completion=proposed_done&limit=100")).notifications;
}
export async function confirmRoutineCompletion(id: string) {
  await apiNoContent(`/api/notifications/${encodeURIComponent(id)}/complete`, { method: "POST" });
}
export async function workerStatus() { return WorkerStatusSchema.parse(await apiJson<unknown>("/api/worker-status")); }
