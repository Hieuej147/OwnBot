import {
  CLI_SHARING_TERMS, OWNER_PROVIDER_TERMS_VERSION, OwnerGatewayProviderSchema, OwnerProviderGrantBodySchema, OwnerSubscriptionProviderSchema, type MemberWebVisit, ownerProviderTerms,
  PROVIDER_NAMES, SHARED_CLI_PROVIDERS, SHARED_PROVIDER_ACCESS, mayManageHostRole, type OwnerGatewayProvider, type OwnerProviderMode, type OwnerProviderUsage, type Person, type ProviderId,
} from "@ownbot/contracts";
import { useRouter } from "expo-router";
import { memo, useCallback, useEffect, useState } from "react";
import { CLAUDE_SUBSCRIPTION_COST_NOTE } from "@ownbot/contracts";
import { providerUsageQuotaInput } from "@ownbot/client-core";
import { Alert, Share, View } from "react-native";
import { Text } from "../shared/text";
import { useAction } from "../../lib/api/use-action";
import { useModels } from "../../lib/bots/queries";
import { useSession } from "../../lib/session/session";
import { useAuth } from "../../lib/session/session-root";
import { getMemberWebVisits, setMemberWebAccess, changeMemberProvider, changeOwnerProvider, createInvitation, restorePerson, revokeInvitation, revokePerson, setPersonRole } from "../../lib/settings/api";
import { useMemberProviders, useMemberWebAccess, useInvitations, usePeople, useRole } from "../../lib/settings/queries";
import { invitationLink, peopleFailure, personDetail } from "../../lib/settings/text";
import { IconButton } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { Row, RowGroup, SelectField, Sheet, SheetItem, TextField, ToggleField } from "../shared/form";
import { Failure, ListScreen } from "../shared/list-screen";
import { UsageQuotaFields } from "./usage-quota-fields";

const roles = [{ value: "member", label: "Member", detail: "Has a private workspace and can use shared bots" }, { value: "admin", label: "Administrator", detail: "Also manages providers and people" }] as const;

export function PeopleScreen() {
  const people = usePeople();
  const [inviting, setInviting] = useState(false);
  return <ListScreen title="People" query={people} failure="Could not load the people." actions={<IconButton icon="plus" label="Invite someone" testID="people-invite" onPress={() => setInviting(true)} />}>
    {(data) => <><People people={data} changed={people.refetch} /><Invitations inviting={inviting} close={() => setInviting(false)} /></>}
  </ListScreen>;
}

function People({ people, changed }: { people: readonly Person[]; changed: () => Promise<unknown> }) {
  const { request } = useSession();
  const router = useRouter();
  const { state } = useAuth();
  const role = useRole();
  const self = state.status === "signed-in" ? state.me.user.id : undefined;
  const [selected, setSelected] = useState<Person>();
  const [showVisits, setShowVisits] = useState(false);
  const [provider, setProvider] = useState<OwnerGatewayProvider>();
  const { busy, error, run } = useAction(peopleFailure);
  const change = (work: (id: string) => Promise<void>) => {
    const person = selected!;
    setSelected(undefined);
    void run(async () => { try { await work(person.id); } finally { await changed(); } });
  };
  const revoke = () => {
    const name = selected!.name ?? selected!.email;
    Alert.alert(`Remove ${name}?`, "This ends their sessions, revokes their device keys and stops their routines. The host keeps their bots and chats.", [
      { text: "Cancel", style: "cancel" }, { text: "Remove access", style: "destructive", onPress: () => change((id) => revokePerson(request, id)) }]);
  };
  const select = useCallback((person: Person) => { setSelected(person); setProvider(undefined); setShowVisits(false); }, []);
  const manageable = (person: Person) => person.id !== self && !!role && !!person.role && mayManageHostRole(role, person.role);
  const openAccess = () => {
    const person = selected!;
    setSelected(undefined);
    router.push({ pathname: "/settings/people/[person]", params: { person: person.id } });
  };
  return <View className="gap-2">
    {role === "owner" && <><AllMembersWebAccess changed={changed} /><TeamKeysForMembers changed={changed} /></>}
    <RowGroup title="On this host">{people.map((person) => <PersonRow key={person.id} person={person} self={person.id === self}
      disabled={busy || !manageable(person)} select={select} />)}</RowGroup>
    <Text className="px-1 text-sm text-muted-foreground">Tap a person to change their role, bots, sessions and access.</Text>
    <Failure text={error} />
    <Sheet title={selected?.name ?? selected?.email ?? ""} open={!!selected} onClose={() => setSelected(undefined)}>
      <SheetItem icon="users" label="Access and sessions" detail={selected?.role === "member" ? "Bots, MCP servers and sign-ins" : "MCP servers and sign-ins"}
        testID="person-access" onPress={openAccess} />
      {role === "owner" && selected?.role && selected.role !== "owner" && <>
        {!selected.revoked && <MemberWebAccess key={`web-${selected.id}`} personId={selected.id}
          update={(allowed) => change((id) => setMemberWebAccess(request, allowed, id))} />}
        <SheetItem icon="clock" label="Visited hosts" onPress={() => setShowVisits(!showVisits)} />
        {showVisits && <VisitedHosts key={`visits-${selected.id}`} personId={selected.id} />}
      </>}
      {role === "owner" && selected?.ownerProviders && !selected.revoked && OwnerGatewayProviderSchema.options.map((id) =>
        <SheetItem key={id} icon="server" label={`Use my ${PROVIDER_NAMES[id]} account`} onPress={() => setProvider(id)} />)}
      {selected && provider && <ProviderGrant key={provider} provider={provider} grant={selected.ownerProviders?.find((entry) => entry.provider === provider)}
        save={(body) => change((id) => changeOwnerProvider(request, id, provider, body))} />}
      {selected?.role === "admin" ? <SheetItem icon="user" label="Make member" onPress={() => change((id) => setPersonRole(request, id, "member"))} />
        : <SheetItem icon="users" label="Make administrator" onPress={() => change((id) => setPersonRole(request, id, "admin"))} />}
      {selected?.revoked && <SheetItem icon="refresh" label="Restore access" onPress={() => change((id) => restorePerson(request, id))} />}
      <SheetItem icon="close" destructive label={selected?.revoked ? "Finish removing access" : "Remove access"} onPress={revoke} />
    </Sheet>
  </View>;
}

const PersonRow = memo(function PersonRow({ person, self, disabled, select }: { person: Person; self: boolean; disabled: boolean; select(person: Person): void }) {
  return <Row icon="user" label={person.name ?? person.email} detail={personDetail(person)} value={self ? "You" : undefined} disabled={disabled} onPress={() => select(person)} />;
});

/** The owner chooses which Team API keys members may use for their private bots. */
function TeamKeysForMembers({ changed }: { changed: () => Promise<unknown> }) {
  const { request } = useSession();
  const providers = useMemberProviders(true);
  const [acknowledged, setAcknowledged] = useState(false);
  const { busy, error, run } = useAction(() => "Could not manage member providers.");
  const apply = (provider: ProviderId, allow: boolean) => {
    void run(async () => {
      try { await changeMemberProvider(request, provider, allow, acknowledged); }
      finally { await Promise.all([providers.refetch(), changed()]); }
    });
  };
  return <RowGroup title="Team keys for members">
    <View className="gap-2 px-4 py-3">
      <Text className="text-sm text-muted-foreground">Enable the model gateway to give members access to the Team API keys saved in Host providers.</Text>
      <ToggleField label="Acknowledge provider terms" note={CLI_SHARING_TERMS} value={acknowledged} onChange={setAcknowledged} />
      {providers.isError ? <Failure text="Could not load member providers." /> : providers.data && SHARED_CLI_PROVIDERS.map((provider) => {
        const allowed = providers.data.includes(provider);
        const access = SHARED_PROVIDER_ACCESS[provider]!;
        return <ToggleField key={provider} label={PROVIDER_NAMES[provider]} value={allowed} disabled={busy || (!allowed && !acknowledged)}
          note={`${access.terms} Save the ${access.key} in Settings, Host providers, ${PROVIDER_NAMES[provider]}.`} onChange={(allow) => apply(provider, allow)} />;
      })}
      <Failure text={error} />
    </View>
  </RowGroup>;
}

function AllMembersWebAccess({ changed }: { changed: () => Promise<unknown> }) {
  const { request } = useSession();
  const setting = useMemberWebAccess();
  const { busy, error, run } = useAction(() => "Could not complete the Web access change. Try again.");
  const apply = (allowed: boolean) => {
    void run(async () => {
      try { await setMemberWebAccess(request, allowed); }
      finally { await Promise.all([setting.refetch(), changed()]); }
    });
  };
  return <RowGroup title="Members may turn on Web access">
    <View className="gap-2 px-3 py-2">
      <Text className="text-sm text-muted-foreground">{setting.isError ? "Could not load the Web access setting."
        : setting.data === undefined ? "Loading Web access setting…" : `Default for members is ${setting.data.allowed ? "on" : "off"}.`}</Text>
      <Text className="text-sm text-muted-foreground">Applying this setting replaces individual permissions.</Text>
      <Button label="Allow all members" secondary disabled={busy || !setting.data} onPress={() => apply(true)} />
      <Button label="Revoke for all members" secondary disabled={busy || !setting.data} onPress={() => apply(false)} />
      <Failure text={error} />
    </View>
  </RowGroup>;
}

function MemberWebAccess({ personId, update }: { personId: string; update(allowed: boolean): void }) {
  const setting = useMemberWebAccess(personId);
  if (setting.isError) return <Failure text="Could not load this member’s Web access setting." />;
  if (!setting.data) return null;
  const { allowed } = setting.data;
  return <SheetItem icon="server" label={allowed ? "Revoke permission to turn on Web access" : "Allow this member to turn on Web access"}
    onPress={() => update(!allowed)} />;
}

function VisitedHosts({ personId }: { personId: string }) {
  const { request } = useSession();
  const [visits, setVisits] = useState<MemberWebVisit[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void getMemberWebVisits(request, personId, controller.signal).then((result) => {
      if (!controller.signal.aborted) setVisits(result.visits);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [request, personId]);
  if (failed) return <Failure text="Could not load visited hosts." />;
  return <View className="gap-2 px-3 py-2">
    {visits?.length ? visits.map(({ host, at }) => <Text key={host + at} className="text-sm text-foreground">{host} · {new Date(at).toLocaleString()}</Text>)
      : <Text className="text-sm text-muted-foreground">{visits ? "No recent hosts recorded." : "Loading visited hosts…"}</Text>}
  </View>;
}

function Invitations({ inviting, close }: { inviting: boolean; close: () => void }) {
  const { origin, request } = useSession();
  const owner = useRole() === "owner";
  const invitations = useInvitations();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"member" | "admin">("member");
  const { busy, error, run } = useAction(() => "Could not change the invitations. Check the address and try again.");
  const create = () => { void run(async () => {
    const { code } = await createInvitation(request, email.trim(), owner ? role : "member");
    close();
    setEmail("");
    void invitations.refetch();
    await Share.share({ message: invitationLink(origin, code) });
  }); };
  const revoke = (id: string, address: string) => Alert.alert(`Cancel the invitation for ${address}?`, "Its link stops working.", [
    { text: "Keep", style: "cancel" }, { text: "Cancel invitation", style: "destructive", onPress: () => { void run(async () => { await revokeInvitation(request, id); await invitations.refetch(); }); } }]);
  return <View className="gap-2">
    {!!invitations.data?.length && <RowGroup title="Waiting invitations">{invitations.data.map((invitation) => <Row key={invitation.id} icon="mail" label={invitation.email}
      detail={`${invitation.role === "admin" ? "Administrator" : "Member"} · until ${new Date(invitation.expiresAt).toLocaleString()}`} disabled={busy || (!owner && invitation.role !== "member")}
      onPress={() => revoke(invitation.id, invitation.email)} />)}</RowGroup>}
    {!inviting && <Failure text={error ?? (invitations.isError ? "Could not load the invitations." : undefined)} />}
    <Sheet title="Invite someone" open={inviting} onClose={close}>
      <View className="gap-4 px-3 pb-1">
        <TextField label="Email" testID="invite-email" value={email} onChangeText={setEmail} editable={!busy} keyboardType="email-address" autoCapitalize="none" autoCorrect={false} autoComplete="email" maxLength={320} />
        {owner && <SelectField label="Role" value={role} options={roles} disabled={busy} onChange={setRole} />}
        <Text className="text-sm text-muted-foreground">The link works once, for 24 hours. Send it only to this person.</Text>
        <Failure text={error} />
        <Button label="Create and share link" testID="invite-create" disabled={busy || !email.trim()} onPress={create} />
      </View>
    </Sheet>
  </View>;
}

function ProviderGrant({ provider, grant, save }: { provider: OwnerGatewayProvider; grant?: OwnerProviderUsage; save(body?: import("@ownbot/contracts").OwnerProviderGrantBody): void }) {
  const subscription = OwnerSubscriptionProviderSchema.safeParse(provider).success;
  const [mode, setMode] = useState<OwnerProviderMode>(grant?.mode ?? (subscription ? "owner_subscription" : "owner_api_key"));
  const [daily, setDaily] = useState(String(grant?.dailyRunLimit ?? ""));
  const [concurrent, setConcurrent] = useState(String(grant?.concurrentRunLimit ?? ""));
  const [model, setModel] = useState(grant?.model ?? "");
  const [tokens, setTokens] = useState(String(grant?.dailyTokenLimit ?? ""));
  const [cost, setCost] = useState(String(grant?.dailyCostLimitUsd ?? ""));
  const models = useModels(provider).data ?? [];
  const modelOptions = [{ value: "", label: "Provider default" }, ...(model && !models.some(({ id }) => id === model) ? [{ value: model, label: model }] : []),
    ...models.map(({ id, name }) => ({ value: id, label: name }))];
  const submit = () => {
    const body = OwnerProviderGrantBodySchema.safeParse({
      mode, dailyRunLimit: daily === "" ? null : Number(daily), concurrentRunLimit: concurrent === "" ? null : Number(concurrent),
      ...providerUsageQuotaInput(provider, tokens, cost),
      termsVersion: OWNER_PROVIDER_TERMS_VERSION, model: model || null,
    });
    if (!body.success) { Alert.alert("Enter a limit within the displayed range."); return; }
    Alert.alert(`Use my ${PROVIDER_NAMES[provider]} account`, ownerProviderTerms(provider), [
      { text: "Cancel", style: "cancel" }, { text: "Acknowledge and save", onPress: () => save(body.data) },
    ]);
  };
  return <View className="gap-2 px-3">
    {subscription ? <SelectField label="Credential" value={mode} options={[
      { value: "owner_subscription", label: "My provider sign-in" },
      { value: "owner_api_key", label: "My API key" },
    ]} onChange={setMode} /> : <Text className="text-sm text-muted-foreground">My API key</Text>}
    <SelectField label="Model" value={model} options={modelOptions} onChange={setModel} />
    <TextField label="Daily run limit (1–10,000)" placeholder="Unlimited" value={daily} onChangeText={setDaily} keyboardType="number-pad" />
    <TextField label="Concurrent run limit (1–100)" placeholder="Unlimited" value={concurrent} onChangeText={setConcurrent} keyboardType="number-pad" />
    <UsageQuotaFields provider={provider} tokens={tokens} setTokens={setTokens} cost={cost} setCost={setCost} />
    {provider === "claude" && mode === "owner_subscription" && <Text className="text-sm text-muted-foreground">{CLAUDE_SUBSCRIPTION_COST_NOTE}</Text>}
    <Button label={grant ? "Update provider access" : "Grant provider access"} onPress={submit} />
    {grant && <Button label="Revoke provider access" onPress={() => save()} />}
  </View>;
}
