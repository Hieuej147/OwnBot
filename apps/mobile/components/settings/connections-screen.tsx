import { CONNECTOR_NAMES, type BeginConnectBody, type Connection } from "@ownbot/contracts";
import { useState } from "react";
import { Alert, View } from "react-native";
import { Text } from "../shared/text";
import { useAction } from "../../lib/api/use-action";
import { useSession } from "../../lib/session/session";
import { beginConnect, checkConnect, removeConnection } from "../../lib/settings/api";
import { useConnections } from "../../lib/settings/queries";
import { connectionsOff } from "../../lib/settings/text";
import { openHttp } from "../content/primitives";
import { Row, RowGroup, TextField } from "../shared/form";
import { Failure, ListScreen } from "../shared/list-screen";

const notes = {
  connected: undefined, not_yet: "Not connected yet. Finish in the browser, then check again.", no_pending: "This sign-in expired. Add the app again.",
  ambiguous: "More than one new account was found, so none was linked. Add the app again and finish once.",
} as const;

export function ConnectionsScreen() {
  const connections = useConnections();
  const { request } = useSession();
  const [search, setSearch] = useState("");
  const [note, setNote] = useState<string>();
  const { busy, error, run } = useAction(() => "Could not change this connection. Try again.");
  const act = (work: () => Promise<void>) => { setNote(undefined); void run(async () => { try { await work(); } finally { await connections.refetch(); } }); };
  const connect = (app: BeginConnectBody) => act(async () => { openHttp((await beginConnect(request, app)).url); });
  const check = (app: BeginConnectBody) => act(async () => { setNote(notes[(await checkConnect(request, app)).status]); });
  const manage = (connection: Connection, name: string) => Alert.alert(name, `Connected ${new Date(connection.createdAt).toLocaleDateString()} through ${CONNECTOR_NAMES[connection.connectorId]}. Removing it takes it away from every bot.`, [
    { text: "Close", style: "cancel" }, { text: "Remove", style: "destructive", onPress: () => act(() => removeConnection(request, connection.id)) }]);

  return <ListScreen title="Connections" query={connections} failure="Could not load the connections.">{(data) => {
    if (!data.config.enabled) return <Text className="text-muted-foreground">{connectionsOff}</Text>;
    const wanted = search.trim().toLowerCase();
    const apps = data.connectors.flatMap((connector) => connector.apps.map((app) => {
      const connection = data.connections.find((item) => item.connectorId === connector.id && item.app === app && item.status === "active");
      const name = data.catalog.find((item) => item.connectorId === connector.id && item.slug === app)?.name ?? app;
      return { connector, app, name, connection, waiting: !connection && connector.pending.includes(app) };
    })).filter(({ app, name }) => !wanted || app.includes(wanted) || name.toLowerCase().includes(wanted))
      .sort((a, b) => Number(!!b.connection) - Number(!!a.connection) || Number(b.waiting) - Number(a.waiting) || a.name.localeCompare(b.name));
    return <View className="gap-3">
      <Text className="text-muted-foreground">Accounts your bots may use. Each bot gets only the apps you turn on for it.</Text>
      <TextField label="Search apps" value={search} onChangeText={setSearch} autoCapitalize="none" autoCorrect={false} />
      <Failure text={error} />
      {note && <Text accessibilityLiveRegion="polite" className="text-foreground">{note}</Text>}
      {apps.length ? <RowGroup>{apps.map(({ connector, app, name, connection, waiting }) => {
        const ref = { connectorId: connector.id, app };
        // A callback connection ends in the browser that is signed in to OwnBot, which a phone app is not.
        const webOnly = !connection && connector.connectMode === "verifier";
        return <Row key={`${connector.id}:${app}`} icon="link" label={name} disabled={busy || webOnly} detail={webOnly ? "Add it on the web" : undefined}
          value={connection ? "Connected" : waiting ? "Check" : webOnly ? undefined : "Add"}
          onPress={() => { if (connection) manage(connection, name); else if (waiting) Alert.alert(name, "Did you finish signing in in the browser?", [
            { text: "Start again", onPress: () => connect(ref) }, { text: "Check now", onPress: () => check(ref) }]); else connect(ref); }} />;
      })}</RowGroup> : <Text className="text-muted-foreground">{wanted ? "No apps match your search." : "No apps are enabled on this host."}</Text>}
    </View>;
  }}</ListScreen>;
}
