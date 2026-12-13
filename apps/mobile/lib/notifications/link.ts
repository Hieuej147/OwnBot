import { MobilePushDataSchema } from "@ownbot/contracts";

export function notificationThread(data: unknown, category: string | null, registrationId: string | null | undefined) {
  if (!registrationId || category !== registrationId) return undefined;
  return MobilePushDataSchema.safeParse(data).data?.threadId;
}
