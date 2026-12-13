import type { AgUiInterrupt, AgUiResumeEntry } from "@assistant-ui/react-ag-ui";
import type { ApprovalInboxItem, AnswerApprovalBody } from "@ownbot/contracts";

export const isExpired = (entry: { expiresAt?: string | undefined }, now: number) =>
  entry.expiresAt !== undefined && !(Date.parse(entry.expiresAt) > now);

export function answerPath(item: Pick<ApprovalInboxItem, "live"> | undefined, interrupt: AgUiInterrupt | undefined) {
  if (item?.live) return "inbox";
  if (interrupt) return "resume";
  return undefined;
}

export function decision(approved: boolean, handOff: boolean, live: boolean): AnswerApprovalBody {
  return handOff && live ? { doneByPerson: approved } : { approved };
}

export function createAnswerQueue() {
  const sent = new Set<string>();
  const noted = new Map<string, AnswerApprovalBody>();
  let busy = false;
  return {
    waiting: (id: string) => noted.has(id),
    answered: (id: string) => sent.has(id),
    async answer({ id, expiresAt, body, open, submit, update, before, now = Date.now }: {
      id: string; expiresAt: string | undefined; body: AnswerApprovalBody; open?: readonly AgUiInterrupt[] | undefined;
      submit: (entries: AgUiResumeEntry[]) => Promise<void>;
      update: () => void;
      before?: (() => Promise<void>) | undefined;
      now?: () => number;
    }) {
      if (busy || sent.has(id) || noted.has(id)) return;
      if (isExpired({ expiresAt }, now())) throw new Error("This request expired.");
      if (open && (!open.some((entry) => entry.id === id) || open.some((entry) => isExpired(entry, now())))) {
        throw new Error("A request in this turn is no longer available. Refreshing the chat.");
      }
      busy = true;
      update();
      try {
        await before?.();
        if (isExpired({ expiresAt }, now())) throw new Error("This request expired.");
        if (!open) {
          await submit([]);
          sent.add(id);
          return;
        }
        noted.set(id, body);
        if (!open.every((entry) => noted.has(entry.id))) return;
        try {
          await submit(open.map((entry) => ({ interruptId: entry.id, status: "resolved", payload: noted.get(entry.id) })));
        } catch (error) {
          noted.delete(id);
          throw error;
        }
        for (const entry of open) {
          noted.delete(entry.id);
          sent.add(entry.id);
        }
      } finally {
        busy = false;
        update();
      }
    },
    isBusy: () => busy,
  };
}
