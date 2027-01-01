import type { UseQueryResult } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import type { ReactNode } from "react";
import { RefreshControl, ScrollView } from "react-native";
import { Text } from "./text";
import { showInitialLoading } from "../../lib/appearance/initial-loading";
import { ScreenHeader } from "../inbox/screen-header";
import { Button } from "./button";
import { SafeArea } from "./safe-area";
import { Skeleton } from "./skeleton";

/** The body of a settings screen: pull to refresh, one loading state and one failure. */
export function ListBody<Data>({ query, failure, children }: { query: UseQueryResult<Data>; failure: string; children: (data: Data) => ReactNode }) {
  const { data, isError, isFetching, isPending, refetch } = query;
  return <ScrollView keyboardShouldPersistTaps="handled" contentContainerClassName="gap-5 px-4 pb-8"
    refreshControl={<RefreshControl refreshing={isFetching && !isPending} onRefresh={() => { void refetch(); }} />}>
    {showInitialLoading(query) && <Skeleton label="Loading" layout="list" />}
    {isError && <><Text accessibilityRole="alert" className="text-destructive">{failure}</Text><Button label="Retry" secondary onPress={() => { void refetch(); }} /></>}
    {data !== undefined && children(data)}
  </ScrollView>;
}

export function ListScreen<Data>({ title, actions, ...body }: { title: string; actions?: ReactNode; query: UseQueryResult<Data>; failure: string; children: (data: Data) => ReactNode }) {
  const router = useRouter();
  return <SafeArea className="flex-1 bg-background">
    <ScreenHeader title={title} back={() => router.back()}>{actions}</ScreenHeader>
    <ListBody {...body} />
  </SafeArea>;
}

export const Failure = ({ text }: { text: string | undefined }) => text ? <Text accessibilityRole="alert" className="text-destructive">{text}</Text> : null;
