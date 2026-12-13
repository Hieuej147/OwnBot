import type { BotOverview } from "@ownbot/contracts";
import { useRouter } from "expo-router";
import { Text, View } from "react-native";
import { useAction } from "../../lib/api/use-action";
import { useSession } from "../../lib/session/session";
import { grantAllTools, removeGrant } from "../../lib/settings/api";
import { useConnections, useGrants } from "../../lib/settings/queries";
import { connectionsOff } from "../../lib/settings/text";
import { ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { ToggleField } from "../shared/form";
import { Failure, ListBody } from "../shared/list-screen";
import { BotScreen } from "./bot-screen";

export function BotAppsScreen() {
  return <BotScreen title="Apps">{(bot) => <Apps bot={bot} />}</BotScreen>;
}

function Apps({ bot }: { bot: BotOverview }) {
  const router = useRouter();
  const { request } = useSession();
  const connections = useConnections();
  const grants = useGrants(bot.id);
  const { busy, error, run } = useAction(() => "Could not change this bot's apps. Try again.");
  return <>
    <ScreenHeader title="Apps" back={() => router.back()} />
    <ListBody query={connections} failure="Could not load the connections.">{(data) => !data.config.enabled ? <Text className="text-muted-foreground">{connectionsOff}</Text> : <>
      <Text className="text-muted-foreground">{bot.runtime.kind === "agui_remote" ? "An external agent brings its own tools." : "Connected accounts this bot may use. It still asks before an action that changes something."}</Text>
      <Failure text={error ?? (grants.isError ? "Could not load this bot's apps." : undefined)} />
      {bot.runtime.kind !== "agui_remote" && grants.data && <View className="gap-2">{data.connections.filter(({ status }) => status === "active").map((connection) => {
        const grant = grants.data.find((item) => item.connectionId === connection.id);
        return <View key={connection.id} className="rounded-xl bg-card px-4 py-2">
          <ToggleField label={data.catalog.find((item) => item.connectorId === connection.connectorId && item.slug === connection.app)?.name ?? connection.app} value={!!grant} disabled={busy}
            note={grant ? grant.allowAllTools ? "All tools" : `${grant.allowedTools.length} tools, picked on the web` : undefined}
            onChange={(on) => { void run(async () => { await (on ? grantAllTools(request, bot.id, connection.id) : removeGrant(request, bot.id, connection.id)); await grants.refetch(); }); }} />
        </View>;
      })}</View>}
      <Button label="Connect more apps" secondary onPress={() => router.push("/settings/connections")} />
    </>}</ListBody>
  </>;
}
