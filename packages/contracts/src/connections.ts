import { z } from "zod";
import { ComposioToolkitSlugSchema } from "./composio.ts";
import { McpServerSlugSchema } from "./mcp.ts";

/**
 * Connections: a user's accounts with apps through a managed connector (rakazo Connection,
 * connections.* routes). Composio is the one connector today; another is one more id here and one more
 * ManagedConnectorAccounts implementation. Tool names, policy keys and audit targets stay per
 * connector (they name where a tool comes from, as MCP's servers do).
 */
export const CONNECTOR_IDS = ["composio"] as const;
export const ConnectorIdSchema = z.enum(CONNECTOR_IDS);
export type ConnectorId = z.infer<typeof ConnectorIdSchema>;
export const CONNECTOR_NAMES: Readonly<Record<ConnectorId, string>> = { composio: "Composio" };

/** An app as OwnBot names it: a server slug's rules, for the same 64-character tool names. */
export const ConnectionAppSlugSchema = McpServerSlugSchema;

/** Reconcile finds a newly connected account. Verifier mode completes a callback. */
export const CONNECT_MODES = ["reconcile", "verifier"] as const;
export type ConnectMode = (typeof CONNECT_MODES)[number];

export const CONNECTION_STATUSES = ["active", "revoked"] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

/** strict(): the user and the account come from the server, never from the body. */
export const BeginConnectBodySchema = z.object({ connectorId: ConnectorIdSchema, app: ConnectionAppSlugSchema }).strict()
  // Composio's own toolkits hold meta-tools the policy never sees (ComposioToolkitSlugSchema).
  .refine((body) => body.connectorId !== "composio" || ComposioToolkitSlugSchema.safeParse(body.app).success, { message: "composio's own toolkits are not allowed", path: ["app"] });
export type BeginConnectBody = z.infer<typeof BeginConnectBodySchema>;

/** `url`: the connector's own link (reconcile) or OwnBot's start route (verifier). */
export const ConnectBeginSchema = z.object({ url: z.string().url(), expiresAt: z.string(), mode: z.enum(CONNECT_MODES) });
export type ConnectBegin = z.infer<typeof ConnectBeginSchema>;

/** Never the connector's account id: it stays on the server. */
export const ConnectionSchema = z.object({
  id: z.string().uuid(),
  connectorId: ConnectorIdSchema,
  app: z.string(),
  status: z.enum(CONNECTION_STATUSES),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Connection = z.infer<typeof ConnectionSchema>;

/** One connector this server has on: the apps it allows and the ones with an open connect flow. */
export const ConnectorStateSchema = z.object({
  id: ConnectorIdSchema,
  name: z.string(),
  connectMode: z.enum(CONNECT_MODES),
  apps: z.array(ConnectionAppSlugSchema),
  pending: z.array(ConnectionAppSlugSchema),
});
export type ConnectorState = z.infer<typeof ConnectorStateSchema>;

export const ConnectionsResponseSchema = z.object({ connections: z.array(ConnectionSchema), connectors: z.array(ConnectorStateSchema) });
export type ConnectionsResponse = z.infer<typeof ConnectionsResponseSchema>;

/** One allowed app for the catalog (rakazo connections.catalog); logo is an https URL from the connector, or null. */
export const ConnectionCatalogItemSchema = z.object({
  connectorId: ConnectorIdSchema,
  slug: ConnectionAppSlugSchema,
  name: z.string().min(1).max(200),
  logo: z.string().url().refine((url) => url.startsWith("https://"), "logo must be https").nullable(),
});
export const ConnectionCatalogSchema = z.object({ apps: z.array(ConnectionCatalogItemSchema) });
export type ConnectionCatalogItem = z.infer<typeof ConnectionCatalogItemSchema>;

/** A catalog app granted to the bot. Logos may also be served as same-origin assets. */
const BotConnectionAppSchema = z.object({
  connectorId: ConnectorIdSchema,
  app: ConnectionAppSlugSchema,
  logo: ConnectionCatalogItemSchema.shape.logo.unwrap().or(z.string().regex(/^\/(?![/\\])[^\\\u0000-\u0020]*$/)).nullable(),
});
export const BotConnectionCatalogSchema = z.object({ apps: z.array(BotConnectionAppSchema) });
export type BotConnectionApp = z.infer<typeof BotConnectionAppSchema>;

/**
 * What "Check connection" found (reconcile): linked, no new account yet, more than one new account (none
 * is linked: Connect again starts a new window), or no open flow (expired, or already used).
 */
export const ConnectCheckSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("connected"), connection: ConnectionSchema }),
  z.object({ status: z.enum(["not_yet", "ambiguous", "no_pending"]) }),
]);
export type ConnectCheck = z.infer<typeof ConnectCheckSchema>;

export const ConnectionToolsSchema = z.object({ tools: z.array(z.object({ name: z.string(), slug: z.string(), readOnly: z.boolean() })) });
export type ConnectionTools = z.infer<typeof ConnectionToolsSchema>;

const TOOL_SLUG_MAX_LENGTH = 128;
/** An app offers at most this many tools (adapters MAX_TOOLS_PER_TOOLKIT). */
const ALLOWED_TOOLS_MAX = 250;

/** What a bot may use of a connection: every tool, or the ones named by the connector's own slugs. */
export const BotConnectionGrantBodySchema = z
  .object({
    allowAllTools: z.boolean(),
    // A connector's slugs may be longer than the tool names made from them.
    allowedTools: z.array(z.string().regex(/^[A-Za-z0-9_-]+$/).max(TOOL_SLUG_MAX_LENGTH)).max(ALLOWED_TOOLS_MAX),
  })
  .strict()
  .refine((body) => !body.allowAllTools || body.allowedTools.length === 0, {
    message: "allowedTools must be empty when allowAllTools is true",
  });
export type BotConnectionGrantBody = z.infer<typeof BotConnectionGrantBodySchema>;

export const BotConnectionGrantSchema = z.object({
  connectionId: z.string().uuid(),
  allowAllTools: z.boolean(),
  allowedTools: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BotConnectionGrant = z.infer<typeof BotConnectionGrantSchema>;

export const ConnectionsConfigSchema = z.object({ enabled: z.boolean() });

export const BotConnectionGrantsResponseSchema = z.object({ grants: z.array(BotConnectionGrantSchema) });
export const BotConnectionGrantResponseSchema = z.object({ grant: BotConnectionGrantSchema });
