import { useEffect, useState, type ReactNode } from "react";
import { MESSAGING_MEMORY_LIMIT, type MessagingMemory, type MessagingProvider } from "@ownbot/contracts";
import { allowBinding, configureMessaging, deleteBindingMemory, listBindingMemories, loadMessagingSettings, messagingUrl, revokeBinding, revokeMessaging } from "../../../lib/bots/messaging";
import type { Bot } from "../../../lib/bots/types";
import { Button } from "../../ui/button";
import { Input, fieldClassName } from "../../ui/input";
import { useDraftState } from "../../account/draft-guard";

export default function MessagingSection({ bot }: { bot: Bot }) {
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof loadMessagingSettings>>>();
  const { metadata, bindings = [], deliveries = [] } = settings ?? {};
  const [expandedBindingId, setExpandedBindingId] = useState<string>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  useDraftState(false, busy);
  async function refresh() { setSettings(await loadMessagingSettings(bot.id)); }
  useEffect(() => { void refresh().catch(() => setError(true)); }, [bot.id]);
  async function perform(action: () => Promise<unknown>): Promise<boolean> { setBusy(true); setError(false); try { await action(); await refresh(); return true; } catch { setError(true); return false; } finally { setBusy(false); } }
  async function configure(data: FormData, provider: MessagingProvider, rotate: boolean) {
    return perform(async () => {
      const get = (key: string) => String(data.get(key) ?? "");
      await configureMessaging(bot.id, provider === "slack" ? { provider, signingSecret: get("signingSecret"), botToken: get("botToken") } : { provider, appId: get("appId"), clientSecret: get("clientSecret") }, rotate);
    });
  }
  return <div className="grid gap-4">
    <p className="text-sm text-muted-foreground">Only verified senders explicitly allowed below can start a run. Replies require a separate opt-in per binding.</p>
    {error && <p role="alert">Messaging could not be updated. Check the configuration and try again.</p>}
    {!metadata ? <p>Loading messaging…</p> : !metadata.providers.length ? <p>Messaging is disabled. Configure Slack or Teams on the server to enable setup.</p> : metadata.providers.map((provider) => {
      const integration = metadata.integrations.find((row) => row.provider === provider);
      return <section key={provider} className="grid gap-2 rounded-xl border border-border p-3"><h3>{provider === "slack" ? "Slack" : "Microsoft Teams"}</h3>
        {integration?.configured && <><p className="text-xs break-all">Request URL: {messagingUrl(provider, integration.id)}</p><Button variant="outline" disabled={busy} onClick={() => void perform(() => revokeMessaging(bot.id, provider))}>Revoke {provider}</Button></>}
        <MessagingForm label={`${provider} credentials`} busy={busy} onSave={(data) => configure(data, provider, !!integration?.configured)}>
          <fieldset disabled={busy} className="grid gap-2">
            {(provider === "slack" ? [["signingSecret", "Signing secret"], ["botToken", "Bot token"]] : [["appId", "App ID"], ["clientSecret", "Client secret"]]).map(([name, label]) => <label key={name} className="grid gap-1 text-sm">{label}<Input name={name} type={name === "appId" ? "text" : "password"} required maxLength={4096} autoComplete="off" /></label>)}
            <Button type="submit">{integration?.configured ? "Rotate credentials" : "Configure provider"}</Button>
          </fieldset>
        </MessagingForm>
        {integration?.configured && <MessagingForm label={`${provider} allowlist`} busy={busy} onSave={(data) => perform(() => allowBinding(bot.id, { provider, workspaceId: String(data.get("workspaceId")), channelId: String(data.get("channelId")), senderId: String(data.get("senderId")), replyEnabled: data.get("replyEnabled") === "on" }))}><fieldset disabled={busy} className="grid gap-2">
          {[["workspaceId", provider === "teams" ? "Tenant ID" : "Workspace ID"], ["channelId", provider === "teams" ? "Conversation ID" : "Channel ID"], ["senderId", provider === "teams" ? "Sender Entra object ID" : "Sender user ID"]].map(([name, label]) => <label key={name} className="grid text-sm">{label}<input name={name} className={fieldClassName} required maxLength={1024} /></label>)}
          <label><input type="checkbox" name="replyEnabled" />Allow automatic replies and routine notifications</label><Button type="submit">Allow sender</Button>
        </fieldset></MessagingForm>}
      </section>;
    })}
    {bindings.map((binding) => {
      const expanded = expandedBindingId === binding.id;
      return <div key={binding.id} className="grid gap-2 rounded-xl border border-border p-3 text-sm">
        <p>{binding.provider}: {binding.workspaceId} / {binding.channelId} / {binding.senderId}</p>
        <p>{binding.enabled ? "Allowed" : "Revoked"} · Replies {binding.replyEnabled ? "enabled" : "disabled"}</p>
        <div className="flex flex-wrap gap-2">
          {binding.enabled && <Button disabled={busy} variant="outline" onClick={() => void perform(() => revokeBinding(bot.id, binding.id))}>Revoke sender</Button>}
          <Button variant="outline" aria-expanded={expanded} onClick={() => setExpandedBindingId(expanded ? undefined : binding.id)}>Saved memories</Button>
        </div>
        {expanded && <BindingMemories key={bot.id} botId={bot.id} bindingId={binding.id} />}
      </div>;
    })}
    <h3>Recent replies</h3><p className="text-xs text-muted-foreground">Uncertain means the provider may have received the reply. It is never retried automatically.</p>
    {deliveries.map((row) => <a key={row.id} className="text-sm underline" href={`?bot=${bot.id}&thread=${row.threadId}`}>{row.provider} · {row.status} · {row.attempts} attempts</a>)}
    <Button disabled={busy} variant="outline" onClick={() => void perform(async () => {})}>Refresh status</Button>
  </div>;
}

function BindingMemories({ botId, bindingId }: { botId: string; bindingId: string }) {
  const [memories, setMemories] = useState<MessagingMemory[]>();
  const [deleting, setDeleting] = useState<string>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let current = true;
    void listBindingMemories(botId, bindingId).then(
      (rows) => { if (current) setMemories(rows); },
      () => { if (current) setError("Saved memories could not be loaded. Close and reopen to try again."); },
    );
    return () => { current = false; };
  }, [botId, bindingId]);

  async function forget(memoryId: string) {
    setDeleting(memoryId);
    setError(undefined);
    try {
      await deleteBindingMemory(botId, bindingId, memoryId);
      setMemories((rows) => rows?.filter(({ id }) => id !== memoryId));
    } catch {
      setError("The memory could not be deleted.");
    } finally {
      setDeleting(undefined);
    }
  }

  return <div className="grid gap-2 border-t border-border pt-2">
    {error && <p role="alert">{error}</p>}
    {!memories && !error && <p role="status">Loading saved memories…</p>}
    {memories?.length === 0 && <p>No saved memories.</p>}
    {!!memories?.length && <>
      <p className="text-muted-foreground">{memories.length} of {MESSAGING_MEMORY_LIMIT} saved memories</p>
      <ul className="grid gap-2">
        {memories.map((memory) => <li key={memory.id} className="flex items-start justify-between gap-3">
          <span className="min-w-0 whitespace-pre-wrap break-words">{memory.text}</span>
          <Button size="sm" variant="outline" disabled={deleting !== undefined} onClick={() => void forget(memory.id)}>
            {deleting === memory.id ? "Deleting…" : "Delete"}
          </Button>
        </li>)}
      </ul>
    </>}
  </div>;
}

/** Each form registers booleans only; saving one provider cannot clear another provider's draft. */
function MessagingForm({ label, busy, onSave, children }: { label: string; busy: boolean; onSave(data: FormData): Promise<boolean>; children: ReactNode }) {
  const [dirty, setDirty] = useState(false);
  const clear = useDraftState(dirty, busy);
  return <form aria-label={label} onChange={() => setDirty(true)} onSubmit={(event) => {
    event.preventDefault(); const form = event.currentTarget;
    void onSave(new FormData(form)).then((saved) => { if (saved) { form.reset(); setDirty(false); clear(); } });
  }}>{children}</form>;
}
