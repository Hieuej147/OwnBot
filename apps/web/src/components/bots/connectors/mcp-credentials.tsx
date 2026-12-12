import { useId, useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ConnectMcpCredentialBodySchema, type McpCredentialStatus } from "@ownbot/contracts";
import { connectMcpCredential, disconnectMcpCredential, listMcpCredentials } from "../../../lib/bots/mcp-credentials";
import { connectorErrorMessage } from "../../../lib/bots/connector-text";
import { useDraftState } from "../../account/draft-guard";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";

export const mcpCredentialsQueryKey = ["mcp-credentials"] as const;

export function McpConnection({ connection, metadata, confirmDelete, canSave = true, onUpdated }: {
  connection: McpCredentialStatus;
  metadata?: ReactNode;
  confirmDelete?: string;
  canSave?: boolean;
  onUpdated?: () => void;
}) {
  const id = useId();
  const client = useQueryClient();
  const [editingRevision, setEditingRevision] = useState<number>();
  const editing = editingRevision !== undefined;
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [deleting, setDeleting] = useState(false);
  useDraftState(editing && dirty, busy);

  async function change(work: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await work();
      setDirty(false);
      setEditingRevision(undefined);
      setDeleting(false);
      await client.invalidateQueries({ queryKey: mcpCredentialsQueryKey });
      onUpdated?.();
    } catch (error) {
      setError(connectorErrorMessage(error));
      await client.invalidateQueries({ queryKey: mcpCredentialsQueryKey });
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!canSave) return;
    if (editingRevision !== connection.serverRevision) {
      form.reset();
      setEditingRevision(undefined);
      setDirty(false);
      setError("The server configuration changed. Open the connection form again.");
      return;
    }
    const parsed = ConnectMcpCredentialBodySchema.safeParse({
      value: new window.FormData(form).get("credential"), serverRevision: editingRevision,
    });
    if (!parsed.success) {
      setError("Enter a valid API token, including its prefix if required.");
      return;
    }
    form.reset();
    setDirty(false);
    void change(() => connectMcpCredential(connection.serverId, parsed.data));
  }

  return (
    <li className="grid gap-2 rounded-xl border border-border p-3">
      <p className="text-sm font-medium">{connection.name}</p>
      <p className="text-xs text-muted-foreground">
        {!connection.enabled ? "Server disabled" : connection.connected ? "Personal account connected" :
          connection.configuredCredentialAvailable ? "Host account available" : "Personal account required"}
      </p>
      {metadata}
      {editing ? (
        <form onSubmit={submit} className="grid gap-2" aria-label={`Connect to ${connection.name}`}>
          <label className="text-sm" htmlFor={id}>API token</label>
          <Input id={id} name="credential" type="password" autoComplete="off" spellCheck={false} required
            placeholder="Include Bearer if required" disabled={busy} onChange={(event) => setDirty(event.target.value !== "")} />
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy}>Save connection</Button>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => {
              setEditingRevision(undefined);
              setDirty(false);
              setError(undefined);
            }}>Cancel</Button>
          </div>
        </form>
      ) : deleting ? <div className="grid gap-2 text-sm">
        <p>{confirmDelete}</p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void change(() => disconnectMcpCredential(connection.serverId))}>Confirm delete</Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setDeleting(false)}>Cancel</Button>
        </div>
      </div> : (
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="outline" disabled={busy || !canSave} onClick={() => {
            setEditingRevision(connection.serverRevision);
            setError(undefined);
          }}>{connection.connected ? "Replace API token" : "Connect your account"}</Button>
          {connection.connected && (
            <Button type="button" size="sm" variant="outline" disabled={busy}
              onClick={() => confirmDelete ? setDeleting(true) : void change(() => disconnectMcpCredential(connection.serverId))}>{confirmDelete ? "Delete" : "Disconnect"}</Button>
          )}
        </div>
      )}
      {error && <p role="alert" className="text-sm">{error}</p>}
    </li>
  );
}

export default function McpCredentials({ showEmpty = true }: { showEmpty?: boolean }) {
  const connections = useQuery({ queryKey: mcpCredentialsQueryKey, queryFn: listMcpCredentials });
  if (!showEmpty && connections.data?.length === 0) return null;
  return (
    <section aria-label="Personal MCP connections" className="grid gap-2">
      <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Personal MCP connections</h3>
      {connections.isPending && <p role="status" className="text-sm">Loading connections…</p>}
      {connections.isError && <p role="alert" className="text-sm">Could not load connections.</p>}
      {connections.data?.length === 0 && <p className="text-sm text-muted-foreground">No MCP servers require a personal account.</p>}
      {connections.data && connections.data.length > 0 &&
        <ul className="grid gap-2">{connections.data.map((connection) => <McpConnection key={connection.serverId} connection={connection} />)}</ul>}
    </section>
  );
}
