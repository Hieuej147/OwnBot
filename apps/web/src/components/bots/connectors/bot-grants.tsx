import { useEffect, useState } from "react";
import type { BotMcpGrant, BotMcpGrantBody, McpServer, McpServerTest } from "@ownbot/contracts";
import { Button } from "../../ui/button";
import { connectionFailureMessage, connectorErrorMessage } from "../../../lib/bots/connector-text";
import { useDraftState } from "../../account/draft-guard";

export interface BotGrantsProps {
  servers: readonly McpServer[];
  grants: readonly BotMcpGrant[];
  onGrant: (serverId: string, body: BotMcpGrantBody) => Promise<void>;
  onRevoke: (serverId: string) => Promise<void>;
  /** Lists a server's tools now, to pick from. */
  onListTools: (serverId: string) => Promise<McpServerTest>;
}

function ToolPicker({ server, grant, onGrant, onListTools }: { server: McpServer; grant: BotMcpGrant } & Pick<BotGrantsProps, "onGrant" | "onListTools">) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(grant.allowedTools));
  const [listed, setListed] = useState<McpServerTest["tools"] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saved = new Set(grant.allowedTools);
  const unchanged = picked.size === saved.size && [...picked].every((tool) => saved.has(tool));
  useDraftState(!unchanged || grant.allowAllTools, busy);
  // A tool the server no longer lists stays visible while it is in the grant, so it can be taken out.
  const names = [...new Set([...(listed ?? []).map((tool) => tool.name), ...picked])].sort((left, right) => left.localeCompare(right));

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

  const list = () =>
    run(async () => {
      const result = await onListTools(server.id);
      if (result.failure) setError(connectionFailureMessage(result.failure));
      else setListed(result.tools);
    });

  return (
    <div className="grid gap-2">
      <div className="grid gap-1">
        {names.map((name) => (
          <label key={name} className="flex min-w-0 items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={picked.has(name)}
              onChange={(event) => {
                const next = new Set(picked);
                if (event.target.checked) next.add(name);
                else next.delete(name);
                setPicked(next);
              }}
            />
            <span className="truncate">{name}</span>
          </label>
        ))}
        {names.length === 0 && <p className="text-xs text-muted-foreground">No tools picked: this bot cannot use this server yet. List its tools to pick some.</p>}
      </div>
      {error && (
        <p role="alert" className="text-sm font-medium">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void list()}>
          List tools
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy || (unchanged && !grant.allowAllTools)}
          onClick={() => void run(() => onGrant(server.id, { allowAllTools: false, allowedTools: [...picked] }))}
        >
          Save tools
        </Button>
      </div>
    </div>
  );
}

function ServerGrant({ server, grant, onGrant, onRevoke, onListTools }: { server: McpServer; grant: BotMcpGrant | undefined } & Omit<BotGrantsProps, "servers" | "grants">) {
  const pickedOnServer = grant !== undefined && !grant.allowAllTools;
  const [picking, setPicking] = useState(pickedOnServer);
  // What the server says wins when it changes (a refetch, another tab); "Pick tools" alone saves nothing.
  useEffect(() => setPicking(pickedOnServer), [pickedOnServer]);
  const [busy, setBusy] = useState(false);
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
      <label className="flex min-w-0 items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          checked={grant !== undefined}
          disabled={busy}
          onChange={(event) =>
            void run(async () => {
              if (event.target.checked) {
                await onGrant(server.id, { allowAllTools: true, allowedTools: [] });
                setPicking(false);
              } else await onRevoke(server.id);
            })
          }
        />
        <span className="truncate">Use {server.name}</span>
        <span className="truncate font-normal text-muted-foreground">{server.slug}</span>
      </label>
      {!server.enabled && grant && <p className="text-xs text-muted-foreground">This server is turned off, so the bot gets none of its tools.</p>}
      {grant && (
        <fieldset className="grid gap-2" disabled={busy}>
          <legend className="sr-only">Tools of {server.name}</legend>
          <div className="flex flex-wrap gap-3 text-sm">
            <label className="flex items-center gap-1.5">
              <input
                type="radio"
                name={`grant-${server.id}`}
                checked={!picking}
                onChange={() =>
                  void run(async () => {
                    await onGrant(server.id, { allowAllTools: true, allowedTools: [] });
                    setPicking(false);
                  })
                }
              />
              All tools
            </label>
            {/* Picking saves nothing yet: until "Save tools", the bot keeps what it has. */}
            <label className="flex items-center gap-1.5">
              <input type="radio" name={`grant-${server.id}`} checked={picking} onChange={() => setPicking(true)} />
              Pick tools
            </label>
          </div>
          {picking && <ToolPicker key={grant.updatedAt} server={server} grant={grant} onGrant={onGrant} onListTools={onListTools} />}
        </fieldset>
      )}
      {error && (
        <p role="alert" className="text-sm font-medium">
          {error}
        </p>
      )}
    </li>
  );
}

/**
 * Which of the user's MCP servers this bot may use, and which of their tools. Render it only with both
 * lists loaded: an absent grant reads as "not assigned", and answering that would replace the real one.
 */
export default function BotGrants({ servers, grants, ...actions }: BotGrantsProps) {
  if (servers.length === 0) return <p className="text-xs text-muted-foreground">Add an MCP server to give this bot its tools.</p>;
  return (
    <ul className="grid gap-2">
      {servers.map((server) => (
        <ServerGrant key={server.id} server={server} grant={grants.find((grant) => grant.serverId === server.id)} {...actions} />
      ))}
    </ul>
  );
}
