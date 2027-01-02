import { ownerUsageText, sessionLabel } from "@ownbot/client-core";
import { CLI_SHARING_TERMS, PROVIDER_NAMES, type BotAccessLevel, type HostSession, type McpServer, type Person, type SharedProviderUsage } from "@ownbot/contracts";
import { useLocalSearchParams } from "expo-router";
import { memo, useCallback, useState } from "react";
import { Alert, View } from "react-native";
import { Text } from "../shared/text";
import { useAction } from "../../lib/api/use-action";
import { useBotRecords } from "../../lib/bots/queries";
import { useSession } from "../../lib/session/session";
import { changePersonAccess, revokePersonSession, setSharedProviderQuota, type PersonAccessChange } from "../../lib/settings/api";
import { memberBotChoices, teamKeyQuota, type MemberBotChoice } from "../../lib/settings/people";
import { UsageQuotaFields } from "./usage-quota-fields";
import { useMcpServers, usePeople, usePersonAccess, usePersonSessions, useRole } from "../../lib/settings/queries";
import { peopleFailure } from "../../lib/settings/text";
import { Button } from "../shared/button";
import { Row, RowGroup, SelectField, ToggleField, TextField, type Option } from "../shared/form";
import { Failure, ListScreen } from "../shared/list-screen";

const levels: readonly Option<BotAccessLevel>[] = [
  { value: "none", label: "None" }, { value: "chat", label: "Chat" }, { value: "manage", label: "Manage", detail: "Also edit the bot and its settings" },
];

/** What one person may use on this host and where they are signed in. */
export function PersonScreen() {
  const { person: personId } = useLocalSearchParams<{ person: string }>();
  const people = usePeople();
  const person = people.data?.find(({ id }) => id === personId);
  return <ListScreen title={person ? person.name ?? person.email : "Access and sessions"} query={people} failure="Could not load this person.">
    {() => person ? <PersonAccess person={person} changed={people.refetch} /> : <Text className="text-muted-foreground">This person is no longer on the host.</Text>}
  </ListScreen>;
}

function PersonAccess({ person, changed }: { person: Person; changed: () => Promise<unknown> }) {
  const owner = useRole() === "owner";
  return <View className="gap-5">
    {person.role === "member" && <BotAccess personId={person.id} owner={owner} />}
    <McpAccess personId={person.id} />
    <Sessions personId={person.id} />
    {owner && !person.revoked && person.sharedProviders?.map((usage) =>
      <TeamKeyQuota key={[usage.provider, usage.dailyRunLimit, usage.concurrentRunLimit, usage.dailyTokenLimit, usage.dailyCostLimitUsd].join(":")} personId={person.id} usage={usage} changed={changed} />)}
  </View>;
}

function useAccessChange(personId: string, changed: () => Promise<unknown>) {
  const { request } = useSession();
  const { busy, error, run } = useAction(peopleFailure);
  const change = useCallback((next: PersonAccessChange) => {
    void run(async () => { try { await changePersonAccess(request, personId, next); } finally { await changed(); } });
  }, [request, personId, changed, run]);
  return { busy, error, change };
}

function BotAccess({ personId, owner }: { personId: string; owner: boolean }) {
  const bots = useBotRecords();
  const access = usePersonAccess(personId);
  const [acknowledged, setAcknowledged] = useState(false);
  const { busy, error, change } = useAccessChange(personId, access.refetch);
  const choices = bots.data && access.data ? memberBotChoices(bots.data, access.data, { owner, acknowledged }) : undefined;
  const choose = useCallback((id: string, level: BotAccessLevel) => change({ kind: "bots", id, level, acknowledgeProviderTerms: acknowledged }), [change, acknowledged]);
  return <RowGroup title="Bots">
    <View className="gap-3 px-4 py-3">
      {owner && <ToggleField label="Acknowledge provider terms" note={CLI_SHARING_TERMS} value={acknowledged} onChange={setAcknowledged} />}
      {bots.isError || access.isError ? <Failure text="Could not load this member’s bot access." />
        : !choices ? <Text className="text-sm text-muted-foreground">Loading bots…</Text>
        : choices.length ? choices.map((choice) => <BotAccessRow key={choice.id} choice={choice} disabled={busy} choose={choose} />)
        : <Text className="text-sm text-muted-foreground">The host has no bots to share yet.</Text>}
      <Failure text={error} />
    </View>
  </RowGroup>;
}

const BotAccessRow = memo(function BotAccessRow({ choice, disabled, choose }: { choice: MemberBotChoice; disabled: boolean; choose(id: string, level: BotAccessLevel): void }) {
  // A locked bot can still be lowered; only the current level and None stay on offer.
  const options = choice.locked ? levels.filter(({ value }) => value === "none" || value === choice.level) : levels;
  return <SelectField label={choice.name} note={choice.note} value={choice.level} options={options} disabled={disabled}
    onChange={(level) => { if (level !== choice.level) choose(choice.id, level); }} />;
});

function McpAccess({ personId }: { personId: string }) {
  const servers = useMcpServers();
  const access = usePersonAccess(personId);
  const { busy, error, change } = useAccessChange(personId, access.refetch);
  const toggle = useCallback((id: string, grant: boolean) => change({ kind: "mcp-servers", id, grant }), [change]);
  if (servers.data?.length === 0) return null;
  return <RowGroup title="MCP servers">
    <View className="gap-1 px-4 py-2">
      {servers.isError || access.isError ? <Failure text="Could not load this person’s MCP server access." />
        : servers.data && access.data ? servers.data.map((server) =>
          <McpServerRow key={server.id} server={server} granted={access.data.mcpServers.includes(server.id)} disabled={busy} toggle={toggle} />)
        : <Text className="text-sm text-muted-foreground">Loading MCP servers…</Text>}
      <Failure text={error} />
    </View>
  </RowGroup>;
}

const McpServerRow = memo(function McpServerRow({ server, granted, disabled, toggle }: { server: McpServer; granted: boolean; disabled: boolean; toggle(id: string, grant: boolean): void }) {
  return <ToggleField label={server.name} value={granted} disabled={disabled} onChange={(grant) => toggle(server.id, grant)} />;
});

function Sessions({ personId }: { personId: string }) {
  const { request } = useSession();
  const sessions = usePersonSessions(personId);
  const { refetch } = sessions;
  const { busy, error, run } = useAction(peopleFailure);
  const revoke = useCallback((session: HostSession) => Alert.alert(`Revoke ${sessionLabel(session)}?`, "That browser or device is signed out now.", [
    { text: "Cancel", style: "cancel" },
    { text: "Revoke session", style: "destructive", onPress: () => { void run(async () => { try { await revokePersonSession(request, personId, session.kind, session.id); } finally { await refetch(); } }); } },
  ]), [request, personId, run, refetch]);
  return <View className="gap-2">
    <RowGroup title="Sessions">
      {sessions.isError ? <View className="px-4 py-3"><Failure text="Could not load the sessions." /></View>
        : !sessions.data ? <Text className="px-4 py-3 text-sm text-muted-foreground">Loading sessions…</Text>
        : sessions.data.length ? sessions.data.map((session) => <SessionRow key={session.id} session={session} disabled={busy} revoke={revoke} />)
        : <Text className="px-4 py-3 text-sm text-muted-foreground">No active sessions.</Text>}
    </RowGroup>
    <Failure text={error} />
  </View>;
}

const SessionRow = memo(function SessionRow({ session, disabled, revoke }: { session: HostSession; disabled: boolean; revoke(session: HostSession): void }) {
  const used = session.lastUsedAt ? `Last used ${new Date(session.lastUsedAt).toLocaleString()}` : `Since ${new Date(session.createdAt).toLocaleString()}`;
  return <Row icon={session.kind === "device" ? "server" : "link"} label={sessionLabel(session)} detail={used} value="Revoke" disabled={disabled} onPress={() => revoke(session)} />;
});

function TeamKeyQuota({ personId, usage, changed }: { personId: string; usage: SharedProviderUsage; changed: () => Promise<unknown> }) {
  const { request } = useSession();
  const [daily, setDaily] = useState(String(usage.dailyRunLimit ?? ""));
  const [concurrent, setConcurrent] = useState(String(usage.concurrentRunLimit ?? ""));
  const [tokens, setTokens] = useState(String(usage.dailyTokenLimit ?? ""));
  const [cost, setCost] = useState(String(usage.dailyCostLimitUsd ?? ""));
  const { busy, error, run } = useAction(() => "Could not save the Team key quota.");
  const quota = teamKeyQuota(usage.provider, { daily, concurrent, tokens, cost });
  const save = () => { if (quota) void run(async () => { await setSharedProviderQuota(request, personId, usage.provider, quota); await changed(); }); };
  return <RowGroup title={`${PROVIDER_NAMES[usage.provider]} Team key`}>
    <View className="gap-3 px-4 py-3">
      <Text className="text-sm text-muted-foreground">{ownerUsageText(usage)}</Text>
      <TextField label="Daily run limit (1–10,000)" placeholder="Unlimited" value={daily} onChangeText={setDaily} keyboardType="number-pad" editable={!busy} />
      <TextField label="Concurrent run limit (1–100)" placeholder="Unlimited" value={concurrent} onChangeText={setConcurrent} keyboardType="number-pad" editable={!busy} />
      <UsageQuotaFields provider={usage.provider} tokens={tokens} setTokens={setTokens} cost={cost} setCost={setCost} />
      {!quota && <Text className="text-sm text-destructive">Enter each limit within the displayed range.</Text>}
      <Button label="Save Team key quota" secondary disabled={busy || !quota} onPress={save} />
      <Failure text={error} />
    </View>
  </RowGroup>;
}
