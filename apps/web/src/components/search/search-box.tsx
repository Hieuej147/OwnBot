import { useEffect, useState } from "react";
import { IconSearchOff } from "@tabler/icons-react";
import type { Bot } from "../../lib/bots/types";
import { SEARCH_QUERY_MAX_LENGTH, searchMessages, type SearchResult } from "../../lib/threads/search";
import { Input } from "../ui/input";
import { cn } from "../../lib/utils";

const DEBOUNCE_MS = 300;

type SearchState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error" }
  | { status: "done"; results: SearchResult[] };

interface SearchBoxProps {
  bots: Bot[];
  /** Open the chat at the result's message. */
  onOpenResult: (threadId: string, messageId: string) => void;
  /** Called when a search starts (true) or ends (false), so the caller can give it the room. */
  onActiveChange: (active: boolean) => void;
  className?: string;
}

/** Search over the user's messages in every bot; each hit opens its bot and chat. */
export default function SearchBox({ bots, onOpenResult, onActiveChange, className }: SearchBoxProps) {
  const [query, setQuery] = useState("");
  const [state, setState] = useState<SearchState>({ status: "idle" });
  const active = query.trim() !== "";

  useEffect(() => {
    onActiveChange(active);
  }, [active, onActiveChange]);

  useEffect(() => {
    const text = query.trim();
    if (!text) {
      setState({ status: "idle" });
      return;
    }
    setState({ status: "loading" });
    const controller = new AbortController();
    const timer = setTimeout(() => {
      searchMessages(text, controller.signal).then(
        (results) => setState({ status: "done", results }),
        () => {
          // An aborted request belongs to a query that has since changed.
          if (!controller.signal.aborted) setState({ status: "error" });
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  return (
    <div role="search" className={cn("flex flex-col gap-2", className)}>
      <Input
        type="search"
        aria-label="Search messages"
        placeholder="Search messages"
        className="rounded-full px-4"
        value={query}
        maxLength={SEARCH_QUERY_MAX_LENGTH}
        onChange={(event) => setQuery(event.target.value)}
      />
      {state.status === "loading" && <p className="px-1 text-xs text-muted-foreground">Searching…</p>}
      {state.status === "error" && (
        <p role="alert" className="px-1 text-xs font-medium">
          Search failed.
        </p>
      )}
      {state.status === "done" && state.results.length === 0 && (
        <div role="status" className="flex flex-col items-center gap-2 px-3 py-10 text-center text-sm text-muted-foreground">
          <IconSearchOff className="size-6" aria-hidden="true" />
          <p>No messages found.</p>
          <p className="text-xs">Try different words.</p>
        </div>
      )}
      {state.status === "done" && state.results.length > 0 && (
        <ul aria-label="Search results" className="flex min-h-0 flex-col gap-1 overflow-y-auto">
          {state.results.map((result) => {
            // A bot that is archived is not in the bot list, so its chats cannot be opened.
            const bot = bots.find((candidate) => candidate.id === result.botId);
            return (
              <li key={`${result.threadId}:${result.messageId}`}>
                <button
                  type="button"
                  disabled={!bot}
                  onClick={() => {
                    setQuery("");
                    onOpenResult(result.threadId, result.messageId);
                  }}
                  className="flex w-full flex-col gap-0.5 rounded-xl border border-border bg-surface px-3 py-2 text-left text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <span className="truncate text-xs font-medium text-muted-foreground">
                    {bot?.name ?? "Archived bot"} · {result.threadTitle ?? "Untitled chat"}
                  </span>
                  <span className="break-words">
                    {result.snippet.map((segment, index) =>
                      segment.highlight ? (
                        <mark key={index} className="rounded-sm bg-foreground/15 px-0.5 font-semibold text-foreground">
                          {segment.text}
                        </mark>
                      ) : (
                        <span key={index}>{segment.text}</span>
                      ),
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
