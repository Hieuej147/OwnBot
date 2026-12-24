import { useInfiniteQuery } from "@tanstack/react-query";
import { listLibraryFiles } from "../../api/artifacts";

/** The file library, a page at a time; filters on the server are the bot and who made the file. */
export function useFileLibrary(filters: { botId?: string; madeByBots: boolean }) {
  return useInfiniteQuery({
    queryKey: ["file-library", filters.botId ?? "all", filters.madeByBots],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => listLibraryFiles({ ...filters, cursor: pageParam }),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}
