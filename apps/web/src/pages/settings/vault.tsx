import { useState, type FormEvent, type ReactNode } from "react";
import { ApiKeyValueSchema, type Vault, type VaultApiKey } from "@ownbot/contracts";
import { usePageSidebar } from "../../app/use-page-sidebar";
import { McpConnection } from "../../components/bots/connectors/mcp-credentials";
import SecretForm from "../../components/bots/connectors/secret-form";
import { WebsiteLoginForm } from "../../components/bots/settings/website-logins";
import PageShell from "../../components/layout/page-shell";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { deleteWebsiteLogin } from "../../lib/bots/website-logins";
import { deleteConfiguredMcpSecret, deleteVaultKey, rotateSecret, updateVaultKey, useVault } from "../../lib/governance/vault-queries";

type Bots = Vault["ownBots"];
type Edit = "replace" | "bots" | "delete";

function displayDate(date: string | null) {
  return date ? <time dateTime={date}>{new Date(date).toLocaleString()}</time> : "Unavailable";
}

function ItemMetadata({ bots, createdAt, lastUsedAt }: { bots: string[]; createdAt: string | null; lastUsedAt: string | null }) {
  return <dl className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-3">
    <div><dt className="font-medium">Bots</dt><dd>{bots.length ? bots.join(", ") : "None"}</dd></div>
    <div><dt className="font-medium">Added</dt><dd>{displayDate(createdAt)}</dd></div>
    <div><dt className="font-medium">Last used</dt><dd>{lastUsedAt ? displayDate(lastUsedAt) : "No use recorded"}</dd></div>
  </dl>;
}

function VaultItem({ name, destination, metadata, canSave, remove, confirmation, replace, chooseBots }: {
  name: string;
  destination: string;
  metadata: ReactNode;
  canSave: boolean;
  remove(): Promise<void>;
  confirmation: string;
  replace(close: () => void): ReactNode;
  chooseBots?: (close: () => void) => ReactNode;
}) {
  const [edit, setEdit] = useState<Edit>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const close = () => setEdit(undefined);

  async function confirm() {
    setBusy(true);
    setError(false);
    try {
      await remove();
      close();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return <li className="grid gap-3 rounded-xl border border-border p-3">
    <div className="min-w-0 break-words text-sm"><p className="font-semibold">{name}</p><p>{destination}</p></div>
    {metadata}
    {edit === "replace" ? replace(close) : edit === "bots" ? chooseBots?.(close) : edit === "delete" ? <div className="grid gap-2 text-sm">
      <p>{confirmation}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void confirm()}>Confirm delete</Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
      </div>
    </div> : <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" variant="outline" disabled={!canSave} onClick={() => setEdit("replace")}>Replace value</Button>
      {chooseBots && <Button type="button" size="sm" variant="outline" onClick={() => setEdit("bots")}>Choose bots</Button>}
      <Button type="button" size="sm" variant="ghost" onClick={() => { setError(false); setEdit("delete"); }}>Delete</Button>
    </div>}
    {error && <p role="alert" className="text-sm">Could not delete {name}. Check where it is used and try again.</p>}
  </li>;
}

export function ApiKeyForm({ item, bots, close, saved }: { item: VaultApiKey; bots?: Bots; close(): void; saved(): Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const value = data.get("value");
    if (!bots) form.reset();
    const parsed = ApiKeyValueSchema.safeParse(value);
    if (!bots && (!window.isSecureContext || !parsed.success)) {
      setFailed(true);
      return;
    }
    setBusy(true);
    setFailed(false);
    try {
      await updateVaultKey(item.id, bots ? { botIds: data.getAll("bot").map(String) } : { value: parsed.data });
      await saved();
      close();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return <form aria-label={`${bots ? "Choose bots for" : "Replace"} ${item.name}`} autoComplete="off"
    className="grid gap-3" onSubmit={(event) => void submit(event)}>
    {bots ? <fieldset disabled={busy} className="grid gap-2 text-sm">
      <legend className="font-medium">Bots that can use {item.name}</legend>
      {bots.map((bot) => <label key={bot.id} className="flex items-center gap-2">
        <input type="checkbox" name="bot" value={bot.id} defaultChecked={item.botIds.includes(bot.id)} />{bot.name}
      </label>)}
    </fieldset> : <label className="grid gap-1 text-sm">New value
      <Input name="value" type="password" autoComplete="off" spellCheck={false} maxLength={4096} disabled={busy} required />
    </label>}
    {failed && <p role="alert" className="text-sm">Could not save changes. Check the input and try again.</p>}
    <div className="flex gap-2"><Button type="submit" size="sm" disabled={busy}>Save</Button>
      <Button size="sm" type="button" variant="ghost" disabled={busy} onClick={close}>Cancel</Button></div>
  </form>;
}

function VaultGroup({ label, children }: { label: string; children: ReactNode[] }) {
  return <section aria-label={label} className="grid gap-2">
    <h2 className="text-base font-semibold">{label}</h2>
    {children.length ? <ul className="grid gap-2">{children}</ul> : <p className="text-sm text-muted-foreground">No matching entries.</p>}
  </section>;
}

function VaultEntries({ vault, refresh }: { vault: Vault; refresh(): Promise<unknown> }) {
  const [search, setSearch] = useState("");
  const canSave = vault.enabled && window.isSecureContext;
  const names = (ids: string[]) => vault.ownBots.filter(({ id }) => ids.includes(id)).map(({ name }) => name);
  const matches = (...words: string[]) => words.some((word) => word.toLowerCase().includes(search.trim().toLowerCase()));
  const configured = new Map<string, Vault["configuredMcp"]>();
  for (const row of vault.configuredMcp) {
    const rows = configured.get(row.id) ?? [];
    rows.push(row);
    configured.set(row.id, rows);
  }

  return <div className="grid gap-6">
    {!vault.enabled && <p role="status" className="text-sm">Set OWNBOT_SECRETS_KEY on the host to save credentials.</p>}
    {vault.enabled && !canSave && <p role="status" className="text-sm">Open OwnBot over HTTPS to save credentials.</p>}
    <label className="grid gap-1 text-sm font-medium">Search Vault<Input type="search" value={search} onChange={(event) => setSearch(event.currentTarget.value)} /></label>
    <VaultGroup label="API keys">
      {vault.keys.filter((key) => matches(key.name, key.label, key.origin, ...names(key.botIds))).map((item) => {
        const bots = names(item.botIds);
        return <VaultItem key={item.id} name={item.name} destination={item.origin} canSave={canSave}
          metadata={<ItemMetadata bots={bots} createdAt={item.createdAt} lastUsedAt={item.lastUsedAt} />}
          confirmation={`Delete ${item.name}? Requests to ${item.origin} using this key${bots.length ? ` from ${bots.join(", ")}` : ""} will stop working.`}
          remove={async () => { await deleteVaultKey(item.id); await refresh(); }}
          replace={(close) => <ApiKeyForm item={item} close={close} saved={refresh} />}
          chooseBots={(close) => <ApiKeyForm item={item} bots={vault.ownBots} close={close} saved={refresh} />} />;
      })}
    </VaultGroup>
    <VaultGroup label="Website logins">
      {vault.logins.filter(({ name, origin, botId }) => matches(name, origin, ...names([botId]))).map((login) => {
        const bots = names([login.botId]);
        return <VaultItem key={login.id} name={login.name} destination={login.origin} canSave={canSave}
          metadata={<ItemMetadata bots={bots} createdAt={login.createdAt} lastUsedAt={login.lastUsedAt} />}
          confirmation={`Delete ${login.name}? ${bots[0] ?? "The bot"} will lose its saved login for ${login.origin}.`}
          remove={async () => { await deleteWebsiteLogin(login.botId, login.id); await refresh(); }}
          replace={(close) => <WebsiteLoginForm botId={login.botId} login={login} onCancel={close} onUpdated={() => { close(); void refresh(); }} />} />;
      })}
    </VaultGroup>
    <VaultGroup label="MCP secrets">
      {[
        ...[...configured.values()].flatMap((rows) => {
          const item = rows[0]!;
          const servers = rows.map(({ serverName }) => serverName);
          const bots = names(rows.flatMap(({ botIds }) => botIds));
          if (!matches(item.name, ...servers, ...bots)) return [];
          return [<VaultItem key={item.id} name={item.name} destination={servers.join(", ")} canSave={canSave}
            metadata={<ItemMetadata bots={bots} createdAt={item.createdAt} lastUsedAt={item.lastUsedAt} />}
            confirmation={`Delete ${item.name}? The MCP servers ${servers.join(", ")} will be disabled${bots.length ? ` for ${bots.join(", ")}` : ""}.`}
            remove={async () => { await deleteConfiguredMcpSecret(item.id, rows.map(({ serverId }) => serverId)); await refresh(); }}
            replace={(close) => <SecretForm secret={{ ...item, configured: true }} onCancel={close}
              onRotate={async (body) => { await rotateSecret(item.id, body); await refresh(); }} />} />];
        }),
        ...vault.personalMcp.filter((item) => matches(item.name, ...names(item.botIds))).map((item) => {
          const bots = names(item.botIds);
          return <McpConnection key={item.id} connection={{ ...item, connected: true, configuredCredentialAvailable: false }}
            canSave={canSave} onUpdated={() => void refresh()}
            metadata={<ItemMetadata bots={bots} createdAt={item.createdAt} lastUsedAt={item.lastUsedAt} />}
            confirmDelete={`Delete your MCP token for ${item.name}? ${bots.length ? bots.join(", ") : "Your bots"} will lose access through your account.`} />;
        }),
      ]}
    </VaultGroup>
  </div>;
}

export default function VaultPage() {
  const { openSidebar } = usePageSidebar();
  const vault = useVault();
  return <PageShell title="Vault" onOpenSidebar={openSidebar}>
    {vault.isPending && <p role="status">Loading saved credentials…</p>}
    {vault.isError && <p role="alert">Could not load saved credentials.</p>}
    {vault.data && <VaultEntries vault={vault.data} refresh={vault.refetch} />}
  </PageShell>;
}
