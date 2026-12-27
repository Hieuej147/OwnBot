import { createHash, randomBytes } from "node:crypto";
import {
  type BeginConnectBody,
  type BotConnectionApp,
  type BotConnectionGrant,
  type BotConnectionGrantBody,
  CONNECTOR_NAMES,
  type ConnectBegin,
  type ConnectCheck,
  type Connection,
  type ConnectionCatalogItem,
  type ConnectionTools,
  type ConnectionsResponse,
  type ConnectorId,
} from "@ownbot/contracts";
import type { ManagedConnectorAccounts } from "@ownbot/adapter-kit";
import {
  type BotConnectionGrantRow,
  type ConnectionRow,
  type Db,
  claimConnectState,
  claimPendingConnect,
  createConnectState,
  createPendingConnect,
  deleteBotConnectionGrant,
  deletePendingConnect,
  forgetRevokedAccount,
  getBotForUser,
  getOpenConnectState,
  getOpenPendingConnect,
  listBotConnectionGrants,
  listConnections,
  listGrantedConnections,
  listPendingApps,
  putBotConnectionGrant,
  revokeConnection,
  saveConnection,
} from "@ownbot/db";

/** The verifier redirect comes back here (per connector: its connect flow names its own callback). */
export const connectionCallbackPath = (connectorId: ConnectorId) => `/api/connections/${connectorId}/callback`;

const SESSION_URI_MAX_LENGTH = 2048;
/** 32 random bytes in base64url. */
const STATE = /^[A-Za-z0-9_-]{43}$/;

export type ConnectionErrorCode = "not_found" | "app_not_allowed" | "connect_failed" | "connector_unavailable" | "bot_archived";

/** A refusal of the connections API; http/errors answers it. not_found covers every state and id the actor does not hold. */
export class ConnectionError extends Error {
  constructor(readonly code: ConnectionErrorCode) {
    super(code);
    this.name = "ConnectionError";
  }
}

export type ConnectionOperation = "begin" | "check" | "complete" | "tools" | "revoke";

/**
 * One managed connector as the service uses it (rakazo ManagedConnectorProvider): its account port, the
 * apps this server allows, how a connection completes, and how its own request failures are told apart
 * from bugs. Composio is the one today (app.ts); another connector is one more entry.
 */
export interface ManagedConnector {
  accounts: ManagedConnectorAccounts;
  apps: ReadonlySet<string>;
  connect: { connectMode: "reconcile" } | { connectMode: "verifier"; publicOrigin: string };
  /** How long a connect flow may stay open. */
  connectTtlMs: number;
  listTools?(connection: ConnectionRow, userId: string, signal: AbortSignal): Promise<ConnectionTools>;
  catalog(signal: AbortSignal): Promise<Omit<ConnectionCatalogItem, "connectorId">[]>;
  /** Logs and returns true for the connector's own request failure; anything else is rethrown as a bug. */
  requestFailed(at: { operation: ConnectionOperation; app: string | null }, error: unknown): boolean;
  /** An account that must not stay connected could not be deleted at the connector. */
  cleanupFailed(app: string): void;
}

const connectionResponse = (row: ConnectionRow): Connection => ({
  id: row.id,
  connectorId: row.connectorId,
  app: row.app,
  status: row.status,
  revision: row.revision,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const grantResponse = (row: BotConnectionGrantRow): BotConnectionGrant => ({
  connectionId: row.connectionId,
  allowAllTools: row.allowAllTools,
  allowedTools: row.allowedTools,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const hashOf = (state: string) => createHash("sha256").update(state).digest("hex");
const validState = (state: string | undefined): state is string => state !== undefined && STATE.test(state);

export interface ConnectionServiceDeps {
  db: Db;
  connectors: Partial<Record<ConnectorId, ManagedConnector>>;
}

export type ConnectionService = ReturnType<typeof createConnectionService>;

/**
 * A user's connections through managed connectors. The user always comes from
 * authentication and the account from the connector's answer to the server's own request: never from a client.
 */
export function createConnectionService({ db, connectors }: ConnectionServiceDeps) {
  const connectorOf = (connectorId: ConnectorId): ManagedConnector => {
    const connector = connectors[connectorId];
    if (!connector) throw new ConnectionError("not_found");
    return connector;
  };
  const enabled = () => (Object.keys(connectors) as ConnectorId[]).filter((id) => connectors[id]).sort();

  /** Fixed codes only in the answer: nothing the connector sent, nothing the request held. The log line says what failed. */
  const upstream = async <T>(
    connector: ManagedConnector,
    at: { operation: ConnectionOperation; app: string | null },
    work: () => Promise<T>,
    code: ConnectionErrorCode = "connector_unavailable",
  ): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (!connector.requestFailed(at, error)) throw error;
      throw new ConnectionError(code);
    }
  };

  /** Takes back an account that must not stay connected; a failure is logged, the caller refuses either way. */
  const deleteRefused = async (connector: ManagedConnector, connectedAccountId: string, app: string, signal: AbortSignal): Promise<void> => {
    try {
      await connector.accounts.deleteAccount({ connectedAccountId, signal });
    } catch (error) {
      if (!connector.requestFailed({ operation: "revoke", app }, error)) throw error;
      connector.cleanupFailed(app);
    }
  };

  /** Stores a completed connection; the account it replaces is deleted at the connector, or left only if it cannot be reached. */
  const link = async (connectorId: ConnectorId, userId: string, app: string, externalAccountId: string, flowId: string, settling: AbortSignal): Promise<Connection> => {
    const saved = await saveConnection(db, { userId, connectorId, app, externalAccountId, flowId });
    if (!saved) throw new ConnectionError("not_found");
    const { connection, replacedAccountId } = saved;
    if (replacedAccountId) await deleteRefused(connectorOf(connectorId), replacedAccountId, app, settling);
    return connectionResponse(connection);
  };

  const verifier = (connectorId: ConnectorId): { connector: ManagedConnector; publicOrigin: string } => {
    const connector = connectorOf(connectorId);
    if (connector.connect.connectMode !== "verifier") throw new ConnectionError("not_found");
    return { connector, publicOrigin: connector.connect.publicOrigin };
  };

  return {
    /** Whether any connector is on (GET /api/config). */
    enabled: () => enabled().length > 0,

    async begin(userId: string, body: BeginConnectBody, signal: AbortSignal): Promise<ConnectBegin> {
      const { connectorId, app } = body;
      const connector = connectorOf(connectorId);
      if (!connector.apps.has(app)) throw new ConnectionError("app_not_allowed");
      if (connector.connect.connectMode === "reconcile") {
        // Stored first: an account made for this link is newer than the flow, whatever the clocks do in between.
        const pending = await createPendingConnect(db, { userId, connectorId, app, ttlMs: connector.connectTtlMs });
        if (!pending) throw new ConnectionError("not_found");
        try {
          const { redirectUrl } = await upstream(connector, { operation: "begin", app }, () => connector.accounts.beginConnect({ userId, toolkit: app, signal }));
          return { url: redirectUrl, expiresAt: pending.expiresAt.toISOString(), mode: "reconcile" };
        } catch (error) {
          await deletePendingConnect(db, { userId, id: pending.id });
          throw error;
        }
      }
      const publicOrigin = connector.connect.publicOrigin;
      const { redirectUrl } = await upstream(connector, { operation: "begin", app }, () =>
        connector.accounts.beginConnect({ userId, toolkit: app, callbackUrl: `${publicOrigin}${connectionCallbackPath(connectorId)}`, signal }),
      );
      const state = randomBytes(32).toString("base64url");
      const flow = await createConnectState(db, { userId, connectorId, app, stateHash: hashOf(state), redirectUrl, ttlMs: connector.connectTtlMs });
      if (!flow) throw new ConnectionError("not_found");
      return { url: `${publicOrigin}/api/connections/${connectorId}/connect/${state}`, expiresAt: flow.expiresAt.toISOString(), mode: "verifier" };
    },

    /**
     * Reconcile (rakazo apps/api/src/router.ts:4798, with a stricter pick): of the active accounts the
     * connector lists for this user and app, the ones made after the open flow began and not already stored.
     * One is linked; none or several link nothing. The user is the authenticated one, never the client's word.
     */
    async check(userId: string, body: BeginConnectBody, signal: AbortSignal): Promise<ConnectCheck> {
      const { connectorId, app } = body;
      const connector = connectorOf(connectorId);
      if (connector.connect.connectMode !== "reconcile") throw new ConnectionError("not_found");
      if (!connector.apps.has(app)) throw new ConnectionError("app_not_allowed");
      const pending = await getOpenPendingConnect(db, { userId, connectorId, app });
      if (!pending) return { status: "no_pending" };
      const listed = await upstream(connector, { operation: "check", app }, () => connector.accounts.listActiveAccounts({ userId, toolkit: app, signal }));
      // An account OwnBot already holds (linked, or revoked and not yet deleted) is never "new".
      const known = new Set((await listConnections(db, { userId, connectorId })).flatMap((row) => (row.externalAccountId ? [row.externalAccountId] : [])));
      const fresh = listed.filter((account) => account.createdAt.getTime() > pending.createdAt.getTime() && !known.has(account.id));
      if (fresh.length === 0) return { status: "not_yet" };
      if (fresh.length > 1) return { status: "ambiguous" };
      if (!(await claimPendingConnect(db, { userId, connectorId, app, id: pending.id }))) return { status: "no_pending" };
      // Claimed: the account is linked even if the browser leaves now.
      return { status: "connected", connection: await link(connectorId, userId, app, fresh[0]!.id, pending.id, new AbortController().signal) };
    },

    /** Where the browser goes on, and how long the cookie may live. Only while the flow is open and the actor's. */
    async start(connectorId: ConnectorId, userId: string, state: string | undefined): Promise<{ state: string; redirectUrl: string; maxAgeSeconds: number }> {
      verifier(connectorId);
      if (!validState(state)) throw new ConnectionError("not_found");
      const open = await getOpenConnectState(db, { userId, stateHash: hashOf(state) });
      if (!open) throw new ConnectionError("not_found");
      return { state, redirectUrl: open.redirectUrl, maxAgeSeconds: open.secondsLeft };
    },

    /**
     * The verifier's redirect. The state is used up before the connector is called, so a replay never
     * reaches it. Whatever the connector then says is checked against the flow: an account that does not
     * match is deleted there and never stored.
     */
    async complete(connectorId: ConnectorId, userId: string, state: string | undefined, sessionUri: string | undefined, signal: AbortSignal): Promise<Connection> {
      const { connector } = verifier(connectorId);
      if (!validState(state) || !sessionUri || sessionUri.length > SESSION_URI_MAX_LENGTH) throw new ConnectionError("not_found");
      const claimed = await claimConnectState(db, { userId, stateHash: hashOf(state) });
      if (!claimed || claimed.connectorId !== connectorId) throw new ConnectionError("not_found");
      const { app } = claimed;
      const completed = await upstream(connector, { operation: "complete", app }, () => connector.accounts.completeConnect({ userId, sessionUri, signal }), "connect_failed");
      const { connectedAccountId } = completed;
      // The account is live from here: a browser that leaves must not stop the check or the cleanup.
      const settling = new AbortController().signal;
      let matches = completed.toolkit === app && connector.apps.has(app);
      if (matches) {
        try {
          matches = await connector.accounts.accountIsActive({ userId, toolkit: app, connectedAccountId, signal: settling });
        } catch (error) {
          if (!connector.requestFailed({ operation: "complete", app }, error)) throw error;
          matches = false;
        }
      }
      if (!matches) {
        await deleteRefused(connector, connectedAccountId, app, settling);
        throw new ConnectionError("connect_failed");
      }
      return link(connectorId, userId, app, connectedAccountId, claimed.id, settling);
    },

    async list(userId: string): Promise<ConnectionsResponse> {
      const ids = enabled();
      const rows = await listConnections(db, { userId });
      return {
        connections: rows.filter((row) => connectors[row.connectorId]).map(connectionResponse),
        connectors: await Promise.all(ids.map(async (id) => {
          const connector = connectors[id]!;
          const pending = await listPendingApps(db, { userId, connectorId: id });
          return { id, name: CONNECTOR_NAMES[id], connectMode: connector.connect.connectMode, apps: [...connector.apps].sort(), pending: pending.filter((app) => connector.apps.has(app)) };
        })),
      };
    },

    /** Every enabled connector's allowed apps with names and logos (rakazo connections.catalog). */
    async catalog(signal: AbortSignal): Promise<ConnectionCatalogItem[]> {
      const lists = await Promise.all(enabled().map(async (id) => (await connectors[id]!.catalog(signal)).map((item) => ({ ...item, connectorId: id }))));
      return lists.flat();
    },

    async catalogForBot(userId: string, botId: string, signal: AbortSignal): Promise<BotConnectionApp[]> {
      if (!(await getBotForUser(db, { userId, botId }))) throw new ConnectionError("not_found");
      const lists = await Promise.all(enabled().map(async (connectorId) => {
        const connector = connectors[connectorId]!;
        const grants = await listGrantedConnections(db, { userId, botId, connectorId });
        const apps = new Set(grants.map(({ app }) => app).filter((app) => connector.apps.has(app)));
        if (apps.size === 0) return [];
        return (await connector.catalog(signal)).filter(({ slug }) => apps.has(slug))
          .map(({ slug: app, logo }) => ({ connectorId, app, logo }));
      }));
      return lists.flat();
    },

    async tools(userId: string, connectionId: string, signal: AbortSignal): Promise<ConnectionTools> {
      const connection = (await listConnections(db, { userId })).find((row) => row.id === connectionId && row.status === "active");
      const connector = connection ? connectors[connection.connectorId] : undefined;
      if (!connection || !connector || !connection.externalAccountId || !connector.apps.has(connection.app)) throw new ConnectionError("not_found");
      if (!connector.listTools) throw new ConnectionError("connector_unavailable");
      const listTools = connector.listTools.bind(connector);
      return upstream(connector, { operation: "tools", app: connection.app }, () => listTools(connection, userId, signal));
    },

    /** Ends the connection here first: from then on no call starts, even if the connector cannot be reached. */
    async revoke(userId: string, connectionId: string, signal: AbortSignal): Promise<void> {
      const revoked = await revokeConnection(db, { userId, connectionId });
      if (!revoked) throw new ConnectionError("not_found");
      if (!revoked.externalAccountId) return;
      const connector = connectors[revoked.connectorId];
      // A connector turned off since: the row is ended here; its account stays until the connector is back.
      if (!connector) return;
      const connectedAccountId = revoked.externalAccountId;
      await upstream(connector, { operation: "revoke", app: revoked.app }, () => connector.accounts.deleteAccount({ connectedAccountId, signal }));
      await forgetRevokedAccount(db, { userId, connectionId });
    },

    async listGrants(userId: string, botId: string): Promise<BotConnectionGrant[]> {
      if (!(await getBotForUser(db, { botId, userId }))) throw new ConnectionError("not_found");
      return (await listBotConnectionGrants(db, { userId, botId })).map(grantResponse);
    },

    async putGrant(userId: string, botId: string, connectionId: string, body: BotConnectionGrantBody): Promise<BotConnectionGrant> {
      const result = await putBotConnectionGrant(db, { userId, botId, connectionId, ...body });
      if (result.status === "bot_archived") throw new ConnectionError("bot_archived");
      if (result.status !== "ok") throw new ConnectionError("not_found");
      return grantResponse(result.grant);
    },

    async removeGrant(userId: string, botId: string, connectionId: string): Promise<void> {
      if (!(await deleteBotConnectionGrant(db, { userId, botId, connectionId }))) throw new ConnectionError("not_found");
    },
  };
}
