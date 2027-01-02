import { BotIdSchema, type BotOverview } from "@ownbot/contracts";
import { useLocalSearchParams, useRouter } from "expo-router";
import type { ReactNode } from "react";
import { View } from "react-native";
import { Text } from "../shared/text";
import { useBotRecord } from "../../lib/bots/queries";
import { useAuth } from "../../lib/session/session-root";
import { ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { SafeArea } from "../shared/safe-area";
import { Skeleton } from "../shared/skeleton";

/** Loads the bot named in the route, then shows its screen. */
export function BotScreen({ title, children }: { title: string; children: (bot: BotOverview) => ReactNode }) {
  const { botId } = useLocalSearchParams<{ botId: string }>();
  const id = BotIdSchema.safeParse(botId).data;
  const signedIn = useAuth().state.status === "signed-in";
  return signedIn ? <LoadedBot key={id} id={id ?? ""} title={title}>{children}</LoadedBot> : null;
}

function LoadedBot({ id, title, children }: { id: string; title: string; children: (bot: BotOverview) => ReactNode }) {
  const router = useRouter();
  const { bot, isError, isPending, refetch } = useBotRecord(id);
  return <SafeArea className="flex-1 bg-background">
    {bot ? children(bot) : <>
      <ScreenHeader title={title} back={() => router.back()} />
      <View className="gap-3 px-5 py-3">
        {isPending ? <Skeleton label="Loading bot" layout="bot" /> : <>
          <Text accessibilityRole="alert" className="text-muted-foreground">
            {isError ? "Could not load this bot. Check your connection." : "This bot no longer exists, or you cannot open it."}
          </Text>
          {isError && <Button label="Retry" secondary onPress={() => { void refetch(); }} />}
        </>}
      </View>
    </>}
  </SafeArea>;
}
