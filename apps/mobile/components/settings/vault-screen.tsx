import type { Vault, VaultApiKey } from "@ownbot/contracts";
import { useState } from "react";
import { Alert, View } from "react-native";
import { Text } from "../shared/text";
import { useAction } from "../../lib/api/use-action";
import { useSession } from "../../lib/session/session";
import { deleteVaultKey, deleteWebsiteLogin, updateVaultKey } from "../../lib/settings/api";
import { useVault } from "../../lib/settings/queries";
import { Button } from "../shared/button";
import { Row, RowGroup, Sheet, SheetItem } from "../shared/form";
import { Failure, ListScreen } from "../shared/list-screen";
import { SecretField } from "../shared/secret-field";

export function VaultScreen() {
  const vault = useVault();
  return <ListScreen title="Vault" query={vault} failure="Could not load the saved credentials.">{(data) => <Entries vault={data} changed={vault.refetch} />}</ListScreen>;
}

function Entries({ vault, changed }: { vault: Vault; changed: () => Promise<unknown> }) {
  const { request } = useSession();
  const [key, setKey] = useState<VaultApiKey>();
  const { busy, error, run } = useAction(() => "Could not change this entry. Check where it is used and try again.");
  const save = (work: () => Promise<unknown>) => run(async () => { await work(); await changed(); });
  const names = (ids: readonly string[]) => vault.ownBots.filter(({ id }) => ids.includes(id)).map(({ name }) => name).join(", ") || "No bots";
  const confirm = (name: string, what: string, work: () => Promise<unknown>) => Alert.alert(`Delete ${name}?`, what, [
    { text: "Cancel", style: "cancel" }, { text: "Delete", style: "destructive", onPress: () => { void save(work); } }]);
  const servers = new Map([...vault.configuredMcp, ...vault.personalMcp].map((item) => [item.id, item.name]));
  const empty = !vault.keys.length && !vault.logins.length && !servers.size;

  return <>
    <Text className="text-muted-foreground">Keys and logins your bots use. Their values are never shown.</Text>
    {!vault.enabled && <Text accessibilityRole="alert" className="text-foreground">Set OWNBOT_SECRETS_KEY on the host to save credentials.</Text>}
    <Failure text={error} />
    {empty && <Text className="text-muted-foreground">Nothing is saved yet. A bot asks for a key when it needs one.</Text>}
    {vault.keys.length > 0 && <RowGroup title="API keys">{vault.keys.map((item) => <Row key={item.id} icon="key" label={item.name} detail={`${item.origin}\n${names(item.botIds)}`} disabled={busy} onPress={() => setKey(item)} />)}</RowGroup>}
    {vault.logins.length > 0 && <RowGroup title="Website logins">{vault.logins.map((login) => <Row key={login.id} icon="lock" label={login.name} detail={`${login.origin}\n${names([login.botId])}`} disabled={busy}
      onPress={() => confirm(login.name, `${names([login.botId])} loses its saved login for ${login.origin}.`, () => deleteWebsiteLogin(request, login.botId, login.id))} />)}</RowGroup>}
    {servers.size > 0 && <View className="gap-1 rounded-xl bg-card p-4">
      <Text className="font-medium text-foreground">MCP secrets</Text>
      <Text className="text-muted-foreground">{[...servers.values()].join(", ")}</Text>
      <Text className="text-sm text-muted-foreground">Manage these on the web.</Text>
    </View>}
    {key && <KeySheet key={key.id} item={key} bots={vault.ownBots} canSave={vault.enabled} busy={busy} error={error} close={() => setKey(undefined)}
      save={(body) => { void save(() => updateVaultKey(request, key.id, body)).then((saved) => { if (saved) setKey(undefined); }); }}
      remove={() => { setKey(undefined); confirm(key.name, `Requests to ${key.origin} with this key stop working.`, () => deleteVaultKey(request, key.id)); }} />}
  </>;
}

function KeySheet({ item, bots, canSave, busy, error, close, save, remove }: {
  item: VaultApiKey; bots: Vault["ownBots"]; canSave: boolean; busy: boolean; error: string | undefined; close: () => void;
  save: (body: { value: string } | { botIds: string[] }) => void; remove: () => void;
}) {
  const [picked, setPicked] = useState<readonly string[]>(item.botIds);
  const changed = picked.length !== item.botIds.length || picked.some((id) => !item.botIds.includes(id));
  return <Sheet title={item.name} open onClose={close}>
    <Text className="px-3 pb-1 text-sm font-semibold text-muted-foreground">Bots that can use it</Text>
    {bots.map((bot) => <SheetItem key={bot.id} label={bot.name} selected={picked.includes(bot.id)} disabled={busy}
      onPress={() => setPicked(picked.includes(bot.id) ? picked.filter((id) => id !== bot.id) : [...picked, bot.id])} />)}
    <View className="gap-4 px-3 py-2">
      {changed && <Button label="Save bots" disabled={busy} onPress={() => save({ botIds: [...picked] })} />}
      {canSave && <SecretField label="Replace the value" action="Save new value" busy={busy} onSave={(value) => save({ value })} />}
      <Failure text={error} />
    </View>
    <SheetItem icon="close" label="Delete key" destructive disabled={busy} onPress={remove} />
  </Sheet>;
}
