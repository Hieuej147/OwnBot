import { confirmRoutineCompletion, getAccessibleBot, listRoutineNotifications, markRoutineNotification, readWorkerStatus, type Db } from "@ownbot/db";
import { RoutineHookError } from "./routine-hooks.ts";
export function createNotificationService(db: Db) {
  return {
    async list(userId: string, botId: string | undefined, query: { cursor?: string; limit: number; completion?: "proposed_done" }) {
      if (botId && !await getAccessibleBot(db, { userId, botId })) throw new RoutineHookError("not_found");
      return listRoutineNotifications(db, { userId, botId, ...query });
    },
    async mark(userId: string, id: string, read: boolean) { if (!await markRoutineNotification(db, userId, id, read)) throw new RoutineHookError("not_found"); },
    async complete(userId: string, id: string) { if (!await confirmRoutineCompletion(db, userId, id)) throw new RoutineHookError("not_found"); },
    status: (userId: string) => readWorkerStatus(db, userId),
  };
}
export type NotificationService = ReturnType<typeof createNotificationService>;
