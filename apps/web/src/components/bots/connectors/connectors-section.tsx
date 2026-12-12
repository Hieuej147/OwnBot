import { useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { McpServer, McpServerTest, Secret } from "@ownbot/contracts";
import type { BotRecord } from "../../../api/bots";
import {
  createMcpServer,
  deleteMcpServer,
  listBotMcpGrants,
  listMcpServers,
  putBotMcpGrant,
  removeBotMcpGrant,
  testMcpServer,
  updateMcpServer,
} from "../../../api/mcp-servers";
import { queryKeys } from "@ownbot/client-core";
import { createSecret, deleteSecret, listSecrets, rotateSecret } from "../../../api/secrets";
import { Button } from "../../ui/button";
import { connectionFailureMessage, connectorErrorMessage } from "../../../lib/bots/connector-text";
import BotGrants from "./bot-grants";
import McpCredentials, { mcpCredentialsQueryKey } from "./mcp-credentials";
import McpServerForm from "./mcp-server-form";
import SecretForm from "./secret-form";
import AppsSection from "./apps-section";
import { useDraftState } from "../../account/draft-guard";

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-2" aria-label={title}>
      <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{title}</h3>
      {children}
    </section>
  );
}

/** A delete that asks once more in place; a refusal (a secret in use) shows here. */
function DeleteButton({ label, onDelete }: { label: string; onDelete: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await onDelete();
    } catch (error) {
      setError(connectorErrorMessage(error));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy}
        aria-label={confirming ? `Confirm delete ${label}` : `Delete ${label}`}
        onClick={() => (confirming ? void confirm() : setConfirming(true))}
      >
        {confirming ? "Confirm delete" : "Delete"}
      </Button>
      {error && (
        <p role="alert" className="w-full text-sm font-medium">
          {error}
        </p>
      )}
    </>
  );
}

function SecretRow({ secret, onChanged }: { secret: Secret; onChanged: () => void }) {
  const [rotating, setRotating] = useState(false);
  return (
    <li className="grid gap-2 rounded-xl border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 grow basis-32">
          <p className="truncate text-sm font-medium">{secret.name}</p>
          <p className="text-xs text-muted-foreground">Updated {new Date(secret.updatedAt).toLocaleString()}</p>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={() => setRotating(true)} aria-label={`Rotate ${secret.name}`}>
          Rotate
        </Button>
        <DeleteButton
          label={secret.name}
          onDelete={async () => {
            await deleteSecret(secret.id);
            onChanged();
          }}
        />
      </div>
      {rotating && (
        <SecretForm
          secret={secret}
          onRotate={async (body) => {
            await rotateSecret(secret.id, body);
            onChanged();
          }}
          onCancel={() => setRotating(false)}
        />
      )}
    </li>
  );
}

/** A list as far as the answer goes: `ready` holds it only once it loaded and its last load did not fail. */
function listState<T>(query: { data: T | undefined; isError: boolean }): { ready: T | null; failed: boolean } {
  return { ready: query.isError || query.data === undefined ? null : query.data, failed: query.isError };
}

function ListStatus({ failed, what }: { failed: boolean; what: string }) {
  return failed ? (
    <p role="alert" className="text-sm font-medium">
      Could not load {what}. Reload to try again.
    </p>
  ) : (
    <p role="status" className="text-xs text-muted-foreground">
      Loading {what}…
    </p>
  );
}

function SecretsGroup({ secrets, failed, onChanged }: { secrets: readonly Secret[] | null; failed: boolean; onChanged: () => void }) {
  const [adding, setAdding] = useState(false);
  return (
    <Group title="Secrets">
      <p className="text-xs text-muted-foreground">Values are stored encrypted and can only be replaced, never read back.</p>
      {!secrets && <ListStatus failed={failed} what="your secrets" />}
      {secrets && secrets.length > 0 && (
        <ul className="grid gap-2">
          {secrets.map((secret) => (
            <SecretRow key={secret.id} secret={secret} onChanged={onChanged} />
          ))}
        </ul>
      )}
      {adding && secrets ? (
        <SecretForm
          secret={null}
          onCreate={async (body) => {
            await createSecret(body);
            onChanged();
          }}
          onCancel={() => setAdding(false)}
        />
      ) : (
        <Button type="button" size="sm" variant="outline" className="w-fit" disabled={!secrets} onClick={() => setAdding(true)}>
          Add secret
        </Button>
      )}
    </Group>
  );
}

/** What a test found: the tools a bot could get, and the names of those it could not (why is in the server log). Shown as text. */
function ConnectionResult({ result }: { result: McpServerTest }) {
  return (
    <div role="status" className="grid gap-1 rounded-xl bg-accent p-3 text-xs break-words">
      {result.failure ? (
        <p className="font-medium">{connectionFailureMessage(result.failure)}</p>
      ) : (
        <p className="font-medium">
          Connected: {result.tools.length} {result.tools.length === 1 ? "tool" : "tools"}.
        </p>
      )}
      {result.tools.length > 0 && (
        <ul className="grid max-h-48 gap-1 overflow-auto">
          {result.tools.map((tool) => (
            <li key={tool.name}>
              <span className="font-medium">{tool.name}</span>
              {tool.readOnly ? " (read-only)" : ""} <span className="text-muted-foreground">{tool.description}</span>
            </li>
          ))}
        </ul>
      )}
      {result.dropped.length > 0 && (
        <>
          <p className="mt-1 font-medium">Left out: {result.dropped.length} (why is in the server log)</p>
          <ul className="grid gap-1">
            {result.dropped.map((dropped, index) => (
              <li key={`${dropped.tool ?? ""}-${index}`} className="font-medium">
                {dropped.tool ?? "More tools"}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function ServerRow({ server, secrets, owner, onChanged }: {
  server: McpServer; secrets: readonly Secret[] | null; owner: boolean; onChanged: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<McpServerTest | null>(null);
  const [error, setError] = useState<string | null>(null);
  useDraftState(false, busy);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (error) {
      setError(connectorErrorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="grid gap-2 rounded-xl border border-border p-3">
      <div className="min-w-0">
        <p className="truncate text-sm font-medium">{server.name}</p>
        <p className="truncate text-xs text-muted-foreground">
          {server.slug} · {server.endpoint}
        </p>
      </div>
      <label className="flex w-fit items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={server.enabled}
          disabled={busy}
          onChange={(event) => {
            const enabled = event.target.checked;
            void run(async () => {
              await updateMcpServer(server.id, { enabled });
              onChanged();
            });
          }}
        />
        Enabled
      </label>
      {owner && server.hasOwnConfiguredSecret && (
        <label className="flex w-fit items-center gap-2 text-sm">
          <input type="checkbox" checked={server.shareOwnerCredential === true} disabled={busy}
            onChange={(event) => {
              const shareOwnerCredential = event.target.checked;
              void run(async () => {
                await updateMcpServer(server.id, { shareOwnerCredential });
                onChanged();
              });
            }} />
          Let people with access use my account when they have no personal connection
        </label>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          aria-label={`Test connection to ${server.name}`}
          onClick={() =>
            void run(async () => {
              setResult(null);
              setResult(await testMcpServer(server.id));
            })
          }
        >
          {busy ? "Working…" : "Test connection"}
        </Button>
        <Button type="button" size="sm" variant="outline" aria-label={`Edit ${server.name}`} disabled={!secrets} onClick={() => setEditing(true)}>
          Edit
        </Button>
        <DeleteButton
          label={server.name}
          onDelete={async () => {
            await deleteMcpServer(server.id);
            onChanged();
          }}
        />
      </div>
      {error && (
        <p role="alert" className="text-sm font-medium">
          {error}
        </p>
      )}
      {result && <ConnectionResult result={result} />}
      {editing && secrets && (
        <McpServerForm
          server={server}
          secrets={secrets}
          onUpdate={async (body) => {
            await updateMcpServer(server.id, body);
            setResult(null);
            onChanged();
          }}
          onCancel={() => setEditing(false)}
        />
      )}
    </li>
  );
}

function ServersGroup({
  servers,
  failed,
  secrets,
  onChanged,
  owner = false,
}: {
  servers: readonly McpServer[] | null;
  failed: boolean;
  owner?: boolean;
  /** Null until they load: the secret field would read "No secret" for a server that has one. */
  secrets: readonly Secret[] | null;
  onChanged: () => void;
}) {
  const [adding, setAdding] = useState(false);
  return (
    <Group title="MCP servers">
      <p className="text-xs text-muted-foreground">Yours, across all bots. Each tool asks before it runs until you choose Always allow.</p>
      {!servers && <ListStatus failed={failed} what="your MCP servers" />}
      {servers && servers.length > 0 && (
        <ul className="grid gap-2">
          {servers.map((server) => (
            <ServerRow key={server.id} server={server} secrets={secrets} owner={owner} onChanged={onChanged} />
          ))}
        </ul>
      )}
      {adding && servers && secrets ? (
        <McpServerForm
          server={null}
          secrets={secrets}
          onCreate={async (body) => {
            await createMcpServer(body);
            onChanged();
          }}
          onCancel={() => setAdding(false)}
        />
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" className="w-fit" disabled={!servers || !secrets} onClick={() => setAdding(true)}>
            Add server
          </Button>
        </div>
      )}
    </Group>
  );
}

/** The Connectors section of the bot panel: the user's secrets and MCP servers, and what this bot may use. */
export default function ConnectorsSection({ bot, scope = "all", onManage }: { bot: BotRecord; scope?: "all" | "bot"; onManage?: () => void }) {
  const queryClient = useQueryClient();
  const local = bot.runtime.kind === "cli";
  const secrets = useQuery({ queryKey: queryKeys.secrets, queryFn: listSecrets, enabled: scope === "all" });
  const servers = useQuery({ queryKey: queryKeys.mcpServers, queryFn: listMcpServers });
  const grants = useQuery({ queryKey: queryKeys.botMcpGrants(bot.id), queryFn: () => listBotMcpGrants(bot.id), enabled: local });

  const secretsChanged = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.secrets });
    // Rotating a secret counts a revision on the servers using it.
    void queryClient.invalidateQueries({ queryKey: queryKeys.mcpServers });
  };
  const serversChanged = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.mcpServers });
    // Deleting a server removes its grants.
    void queryClient.invalidateQueries({ queryKey: queryKeys.botMcpGrants(bot.id) });
  };
  const grantsChanged = () => void queryClient.invalidateQueries({ queryKey: queryKeys.botMcpGrants(bot.id) });

  const secretList = listState(secrets);
  const serverList = listState(servers);
  const grantList = listState(grants);

  return (
    <div className="grid gap-5 border-t border-border pt-4">
      <h2 className="text-sm font-semibold">Connectors</h2>
      <Group title="This bot">
        {!local ? (
          <p className="text-xs text-muted-foreground">An external agent brings its own tools: connectors are for CLI bots.</p>
        ) : !serverList.ready || !grantList.ready ? (
          <ListStatus failed={serverList.failed || grantList.failed} what="what this bot may use" />
        ) : (
          <BotGrants
            servers={serverList.ready}
            grants={grantList.ready}
            onGrant={async (serverId, body) => {
              await putBotMcpGrant(bot.id, serverId, body);
              grantsChanged();
            }}
            onRevoke={async (serverId) => {
              await removeBotMcpGrant(bot.id, serverId);
              grantsChanged();
            }}
            onListTools={testMcpServer}
          />
        )}
      </Group>
      {scope === "all" && <ServersGroup servers={serverList.ready} failed={serverList.failed} secrets={secretList.ready} onChanged={serversChanged} />}
      {local && <AppsSection botId={bot.id} local={local} scope={scope === "bot" ? "grants" : "all"} />}
      {scope === "all" && <SecretsGroup secrets={secretList.ready} failed={secretList.failed} onChanged={secretsChanged} />}
      {onManage && <Button variant="outline" onClick={onManage}>Manage account connections</Button>}
    </div>
  );
}

/** Account resources have no bot context; this screen cannot grant a bot any tool. */
export function AccountConnectors({ section, owner }: { section: "connections" | "secrets"; owner: boolean }) {
  const client = useQueryClient();
  const secrets = useQuery({ queryKey: queryKeys.secrets, queryFn: listSecrets });
  const servers = useQuery({ queryKey: queryKeys.mcpServers, queryFn: listMcpServers, enabled: section === "connections" });
  const secretList = listState(secrets);
  const serverList = listState(servers);
  const changed = () => {
    void client.invalidateQueries({ queryKey: queryKeys.secrets });
    void client.invalidateQueries({ queryKey: queryKeys.mcpServers });
    void client.invalidateQueries({ queryKey: ["bots"] });
    void client.invalidateQueries({ queryKey: mcpCredentialsQueryKey });
  };
  return <div className="grid gap-5">
    <p className="text-sm text-muted-foreground">These resources belong to your account. Each CLI bot receives access separately in its Connections settings.</p>
    {section === "connections" ? <>
      <section aria-label="Integrations" className="grid gap-2"><h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Apps</h3><AppsSection local={false} scope="accounts" /></section>
      <McpCredentials showEmpty={false} />
      <details className="group rounded-xl border border-border p-3" open={serverList.ready ? serverList.ready.length > 0 : undefined}>
        <summary className="cursor-pointer list-none text-sm text-muted-foreground">Advanced · MCP servers</summary>
        <div className="mt-3"><ServersGroup servers={serverList.ready} failed={serverList.failed} secrets={secretList.ready} owner={owner} onChanged={changed} /></div>
      </details>
    </> : <SecretsGroup secrets={secretList.ready} failed={secretList.failed} onChanged={changed} />}
  </div>;
}
