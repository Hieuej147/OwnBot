import type { AndroidHeadlessPushDataSchema } from "@ownbot/contracts";
import type { z } from "zod";
import { createHostRequest, type HostRequest } from "../api/host";
import { saveChatHistory } from "../chat/chat-history";
import type { SavedChats } from "../saved/saved-chats";
import { parseStoredSession } from "../session/session";
import { resolveHeadlessContent } from "./content";

interface AndroidContentOptions {
  readSession: () => Promise<string | null>;
  registered: () => Promise<boolean>;
  transport: HostRequest;
  savedChatsFor: (origin: string, userId: string, signal: AbortSignal) => SavedChats;
  development: boolean;
}

export function resolveAndroidContent(data: Omit<z.infer<typeof AndroidHeadlessPushDataSchema>, "registrationId">,
  signal: AbortSignal, options: AndroidContentOptions) {
  let session: ReturnType<typeof parseStoredSession> | undefined;
  let stored: string | null;
  return resolveHeadlessContent(async () => {
    stored = await options.readSession();
    if (!stored || !await options.registered()) return;
    session = parseStoredSession(stored, options.development);
    return createHostRequest(session.origin, session.key, options.transport);
  }, data, signal, (thread, snapshot) => {
    if (!session || signal.aborted) return Promise.resolve();
    const saved = options.savedChatsFor(session.origin, session.me.user.id, signal);
    return saveChatHistory(saved, thread, snapshot, signal, async () =>
      await options.readSession() === stored && await options.registered());
  });
}
