import { ThreadIdSchema } from "@ownbot/contracts";

let pending: string | undefined;
const listeners = new Set<() => void>();

export function parseThreadId(value: unknown) {
  const parsed = ThreadIdSchema.safeParse(value);
  return parsed.success ? parsed.data.toLowerCase() : undefined;
}

export function parseChatLink(path: string) {
  const match = /^(?:ownbot:\/\/\/?|\/?)chat\/([^/?#]+)$/i.exec(path);
  return parseThreadId(match?.[1]);
}

export function redirectChatLink({ path, initial }: { path: string; initial: boolean }) {
  if (!/^(?:ownbot:\/\/\/?|\/?)chat(?:[/?#]|$)/i.test(path)) return path;
  const id = parseChatLink(path);
  if (id) {
    pending = id;
    listeners.forEach((listener) => listener());
  }
  return initial ? "/" : null;
}

export const pendingChatLink = {
  current: () => pending,
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  take() {
    const id = pending;
    pending = undefined;
    listeners.forEach((listener) => listener());
    return id;
  },
};
