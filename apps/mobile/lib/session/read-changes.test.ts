import { QueryClient, type InfiniteData } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
import type { ThreadPage } from "@ownbot/contracts";
import { mobileChatsKey } from "../inbox/inbox";
import { applyReadChange } from "./read-changes";

const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";

test("a chat read elsewhere updates the cached and saved unread state in place", () => {
  const client = new QueryClient();
  const row = (threadId: string) => ({ id: threadId, unread: true }) as ThreadPage["threads"][number];
  client.setQueryData<InfiniteData<ThreadPage>>(mobileChatsKey, { pageParams: [undefined], pages: [{ threads: [row(id), row(other)] } as ThreadPage] });
  client.setQueryData(["mobile", "chat", id], row(id));
  const saved = { updateUnread: vi.fn(async () => undefined) };

  applyReadChange(client, saved, { topic: "thread-read", id, position: { seq: 4, manualUnreadSeq: 0, unread: false } });
  applyReadChange(client, saved, { topic: "thread", id: other });

  expect(client.getQueryData<InfiniteData<ThreadPage>>(mobileChatsKey)?.pages[0]?.threads.map(({ unread }) => unread)).toEqual([false, true]);
  expect(client.getQueryData(["mobile", "chat", id])).toMatchObject({ unread: false });
  expect(client.getQueryState(mobileChatsKey)?.isInvalidated).toBe(false);
  expect(saved.updateUnread.mock.calls).toEqual([[id, false]]);
});
