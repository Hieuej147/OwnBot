import { OWNER_PROVIDER_TERMS_VERSION, OwnerGatewayProviderSchema, OwnerProviderGrantBodySchema, ownerProviderTerms, PROVIDER_NAMES, mayManageHostRole, type OwnerGatewayProvider, type OwnerProviderMode, type OwnerProviderUsage, type Person } from "@ownbot/contracts";
import { useState } from "react";
import { Alert, Share, Text, View } from "react-native";
import { useAction } from "../../lib/api/use-action";
import { useSession } from "../../lib/session/session";
import { useAuth } from "../../lib/session/session-root";
import { changeOwnerProvider, createInvitation, restorePerson, revokeInvitation, revokePerson, setPersonRole } from "../../lib/settings/api";
import { useInvitations, usePeople, useRole } from "../../lib/settings/queries";
import { invitationLink, peopleFailure, personDetail } from "../../lib/settings/text";
import { IconButton } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { Row, RowGroup, SelectField, Sheet, SheetItem, TextField } from "../shared/form";
import { Failure, ListScreen } from "../shared/list-screen";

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
  const { state } = useAuth();
  const role = useRole();
  const self = state.status === "signed-in" ? state.me.user.id : undefined;
  const [selected, setSelected] = useState<Person>();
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
  return <View className="gap-2">
    <RowGroup title="On this host">{people.map((person) => <Row key={person.id} icon="user" label={person.name ?? person.email} detail={personDetail(person)}
      value={person.id === self ? "You" : undefined} disabled={busy || person.id === self || !role || !person.role || !mayManageHostRole(role, person.role)}
      onPress={() => { setSelected(person); setProvider(undefined); }} />)}</RowGroup>
    <Text className="px-1 text-sm text-muted-foreground">Choose which bots a member can use on the web.</Text>
    <Failure text={error} />
    <Sheet title={selected?.name ?? selected?.email ?? ""} open={!!selected} onClose={() => setSelected(undefined)}>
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
  const [mode, setMode] = useState<OwnerProviderMode>(grant?.mode ?? "owner_subscription");
  const [daily, setDaily] = useState(String(grant?.dailyRunLimit ?? ""));
  const [concurrent, setConcurrent] = useState(String(grant?.concurrentRunLimit ?? ""));
  const submit = () => {
    const body = OwnerProviderGrantBodySchema.safeParse({
      mode, dailyRunLimit: daily === "" ? null : Number(daily), concurrentRunLimit: concurrent === "" ? null : Number(concurrent),
      termsVersion: OWNER_PROVIDER_TERMS_VERSION,
    });
    if (!body.success) { Alert.alert("Enter a run limit within the displayed range."); return; }
    Alert.alert(`Use my ${PROVIDER_NAMES[provider]} account`, ownerProviderTerms(provider), [
      { text: "Cancel", style: "cancel" }, { text: "Acknowledge and save", onPress: () => save(body.data) },
    ]);
  };
  return <View className="gap-2 px-3">
    <SelectField label="Credential" value={mode} options={[
      { value: "owner_subscription", label: "My provider sign-in" },
      { value: "owner_api_key", label: "My API key" },
    ]} onChange={setMode} />
    <TextField label="Daily run limit (1–10,000)" placeholder="Unlimited" value={daily} onChangeText={setDaily} keyboardType="number-pad" />
    <TextField label="Concurrent run limit (1–100)" placeholder="Unlimited" value={concurrent} onChangeText={setConcurrent} keyboardType="number-pad" />
    <Button label={grant ? "Update provider access" : "Grant provider access"} onPress={submit} />
    {grant && <Button label="Revoke provider access" onPress={() => save()} />}
  </View>;
}
