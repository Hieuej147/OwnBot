import { ChangeNotificationSchema, type ChangeEvent } from "@ownbot/contracts";
import { ACTOR_REVOKED_CHANNEL, CHANGE_CHANNEL, readActorRevocation, type DatabaseHandle } from "@ownbot/db";

type Subscriber = { send: (change?: ChangeEvent) => void; revoke: () => void };

export function createChangeFeed(listen?: DatabaseHandle["listen"]) {
  const subscribers = new Map<string, Set<Subscriber>>();
  let listening: Promise<unknown> | undefined;
  let revocations: Promise<unknown> | undefined;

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
      for (const { send } of subscribers.get(id) ?? []) send(parsed.data.change);
    }
  }

  function ready() {
    // Postgres.js calls this again after re-LISTEN. Refresh clients that may have missed changes.
    for (const user of subscribers.values()) for (const { send } of user) send();
  }

  return {
    start() {
      if (!listen) return;
      listening ??= listen(CHANGE_CHANNEL, deliver, ready).catch((error) => {
        listening = undefined;
        throw error;
      });
      revocations ??= listen(ACTOR_REVOKED_CHANNEL, (payload) => {
        const { userId } = readActorRevocation(payload);
        for (const { revoke } of subscribers.get(userId) ?? []) revoke();
      }).catch((error) => {
        revocations = undefined;
        throw error;
      });
      return Promise.all([listening, revocations]);
    },
    subscribe(userId: string, send: Subscriber["send"], revoke: Subscriber["revoke"]) {
      const user = subscribers.get(userId) ?? new Set<Subscriber>();
      const subscriber = { send, revoke };
      user.add(subscriber);
      subscribers.set(userId, user);
      return () => {
        user.delete(subscriber);
        if (!user.size) subscribers.delete(userId);
      };
    },
  };
}
