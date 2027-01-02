import { SEARCH_QUERY_MAX_LENGTH, SearchQuerySchema, type SearchResult } from "@ownbot/contracts";
import { useIsFocused, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { FlatList, Pressable, View } from "react-native";
import { Text, TextInput } from "../shared/text";
import { chatMessageLink } from "../../lib/inbox/chat-link";
import { loadMessageSearch, SearchConnectionError } from "../../lib/inbox/message-search";
import { useBots } from "../../lib/inbox/use-inbox";
import { useSession } from "../../lib/session/session";
import { Button } from "../shared/button";
import { SafeArea } from "../shared/safe-area";
import { ScreenHeader } from "./screen-header";

type SearchState = { input: string; results: SearchResult[] } | { input: string; error: "offline" | "failed" };

export function MessageSearchScreen() {
  const router = useRouter();
  const focused = useIsFocused();
  const { foreground, request } = useSession();
  const bots = useBots(focused).data;
  const [input, setInput] = useState("");
  const [state, setState] = useState<SearchState>();
  const [attempt, setAttempt] = useState(0);
  const validation = SearchQuerySchema.safeParse(input);
  const text = validation.data;

  useEffect(() => {
    if (!focused || !foreground || foreground.aborted || !text) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([foreground, controller.signal]);
    const timer = setTimeout(() => {
      void loadMessageSearch(request, text, signal, (results) => setState({ input, results }),
        (error) => setState({ input, error: error instanceof SearchConnectionError ? "offline" : "failed" }));
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [attempt, focused, foreground, input, request, text]);

  const current = state?.input === input ? state : undefined;
  const offline = !foreground || (current && "error" in current && current.error === "offline");
  const results = current && "results" in current ? current.results : [];
  const status = offline ? "Connect to OwnBot to search messages." : !input.trim() ? undefined
    : !text ? "Enter a valid search query."
    : !current ? "Searching…"
    : "error" in current ? "Search failed."
    : results.length === 0 ? "No messages found." : undefined;

  return <SafeArea className="flex-1 bg-background">
    <ScreenHeader title="Search messages" back={() => router.back()} />
    <TextInput autoFocus value={input} onChangeText={(value) => { setState(undefined); setInput(value); }}
      accessibilityLabel="Search messages" testID="message-search-input" placeholder="Search messages" maxLength={SEARCH_QUERY_MAX_LENGTH}
      placeholderTextColorClassName="accent-muted-foreground" returnKeyType="search"
      className="mx-4 mb-3 min-h-12 rounded-full border border-border bg-card px-5 text-base text-foreground" />
    <FlatList data={results} testID="message-search-results" keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-2 px-4 pb-6" keyExtractor={(item) => `${item.threadId}:${item.messageId}`}
      ListEmptyComponent={status ? <View className="items-start gap-2 py-3">
        <Text accessibilityLiveRegion="polite" className="text-muted-foreground">{status}</Text>
        {foreground && current && "error" in current && <Button label="Retry" secondary onPress={() => { setState(undefined); setAttempt((previous) => previous + 1); }} />}
      </View> : undefined}
      renderItem={({ item }) => {
        const bot = bots?.find(({ id }) => id === item.botId);
        const href = bot ? chatMessageLink(item.threadId, item.messageId) : undefined;
        const created = new Date(item.createdAt);
        return <Pressable accessibilityRole="link" accessibilityState={{ disabled: !href }} disabled={!href}
          testID={`message-search-result-${item.messageId}`} onPress={() => { if (href) router.push(href); }}
          className="gap-1 rounded-xl border border-border bg-card px-4 py-3 active:bg-muted disabled:opacity-60">
          <Text className="text-sm font-semibold text-muted-foreground">{bot?.name ?? (bots ? "Archived bot" : "OwnBot")}</Text>
          <Text className="font-semibold text-foreground">{item.threadTitle ?? "Untitled chat"}</Text>
          <Text className="text-foreground">{item.snippet.map(({ text: snippet, highlight }, index) =>
            <Text key={index} className={highlight ? "bg-muted font-bold" : undefined}>{snippet}</Text>)}</Text>
          {!Number.isNaN(created.getTime()) && <Text className="text-sm text-muted-foreground">{created.toLocaleString()}</Text>}
        </Pressable>;
      }} />
  </SafeArea>;
}
