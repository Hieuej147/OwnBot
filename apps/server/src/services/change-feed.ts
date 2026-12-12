import { ChangeNotificationSchema, type ChangeEvent } from "@ownbot/contracts";
import { CHANGE_CHANNEL, type DatabaseHandle } from "@ownbot/db";

type Subscriber = (change?: ChangeEvent) => void;

export function createChangeFeed(listen?: DatabaseHandle["listen"]) {
  const subscribers = new Map<string, Set<Subscriber>>();
  let listening: Promise<unknown> | undefined;

  function deliver(payload: string) {
    let message: unknown;
    try {
      message = JSON.parse(payload);
    } catch {
      return;
    }
    const parsed = ChangeNotificationSchema.safeParse(message);
    if (!parsed.success) return;
    for (const id of parsed.data.userIds) {
      for (const send of subscribers.get(id) ?? []) send(parsed.data.change);
    }
  }

  function ready() {
    // Postgres.js calls this again after re-LISTEN. Refresh clients that may have missed changes.
    for (const user of subscribers.values()) for (const send of user) send();
  }

  return {
    start() {
      if (!listen) return;
      return listening ??= listen(CHANGE_CHANNEL, deliver, ready).catch((error) => {
        listening = undefined;
        throw error;
      });
    },
    subscribe(userId: string, send: Subscriber) {
      const user = subscribers.get(userId) ?? new Set<Subscriber>();
      user.add(send);
      subscribers.set(userId, user);
      return () => {
        user.delete(send);
        if (!user.size) subscribers.delete(userId);
      };
    },
  };
}
