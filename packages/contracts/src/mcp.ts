import { z } from "zod";
import { TOOL_RESULT_MAX_BYTES } from "./events.ts";

import { RotateSecretBodySchema } from "./secrets.ts";

/** Every MCP tool's name starts with this, so it cannot take a built-in tool's name. */
export const MCP_TOOL_PREFIX = "mcp__";
export const MCP_SERVERS_PER_USER_MAX = 10;
export const MCP_ENDPOINT_MAX_LENGTH = 2048;
const MCP_SERVER_NAME_MAX_LENGTH = 120;
/** A server may list at most this many tools (adapters MAX_TOOLS_PER_SERVER). */
const MCP_ALLOWED_TOOLS_MAX = 250;
/** `mcp__<slug>__<tool>` is at most 64 characters, so no tool name is longer than this. */
export const MCP_TOOL_NAME_MAX_LENGTH = 64;

/** Room in connectors_load_tool's result for all but the schema: a 64-character id and a 1024-unit description, every unit escaped to 6 bytes. */
const MCP_LOAD_ENVELOPE_BYTES = 8 * 1024;
/**
 * The largest input schema of an MCP tool, as JSON in UTF-8. Larger tools are dropped at discovery:
 * loading one could not fit a tool result, and the model would get cut JSON instead of its schema.
 */
export const MCP_TOOL_SCHEMA_MAX_BYTES = Math.min(100_000, TOOL_RESULT_MAX_BYTES - MCP_LOAD_ENVELOPE_BYTES);

// Compatibility exports for callers and historical connector-only transcripts.
export { CONNECTORS_SEARCH_TOOL, CONNECTORS_LOAD_TOOL, CONNECTORS_EXECUTE_TOOL, storedCallTarget } from "./tool-catalog.ts";

/** The remote transports: an endpoint dialled by the server. */
export const MCP_TRANSPORTS = ["streamable_http", "sse"] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];
/**
 * Short enough to leave room for the tool in a 64-character name. "__" or a final "_" would make that
 * name ambiguous: "a_" + "x" and "a" + "_x" both spell mcp__a___x.
 */
export const McpServerSlugSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9_-]{0,22}[a-z0-9-])?$/)
  .refine((slug) => !slug.includes("__"), 'a slug may not contain "__"');

/** Headers the server sets itself or that would change how a request is framed or routed. */
export const RESERVED_CREDENTIAL_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "connection",
  "content-length",
  "content-type",
  "cookie",
  "host",
  "transfer-encoding",
  "user-agent",
]);
/** Headers an MCP client sets itself on top of RESERVED_CREDENTIAL_HEADERS. */
const MCP_RESERVED_HEADERS: ReadonlySet<string> = new Set(["last-event-id", "mcp-protocol-version", "mcp-session-id"]);
export const HTTP_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MCP_SECRET_HEADER_MAX_LENGTH = 128;

/** The header a server's secret is sent on. */
const McpSecretHeaderSchema = z
  .string()
  .max(MCP_SECRET_HEADER_MAX_LENGTH)
  .regex(HTTP_HEADER_NAME)
  .refine((header) => {
    const name = header.toLowerCase();
    return !RESERVED_CREDENTIAL_HEADERS.has(name) && !MCP_RESERVED_HEADERS.has(name);
  }, "a header OwnBot does not set itself");

/** Lower case: the id is compared with the stored one to tell whether the reference changed. */
const SecretIdSchema = z.string().uuid().transform((id) => id.toLowerCase());

/** A URL that does not parse passes here: the server's check says why it cannot be used. */
function carriesNoCredentials(endpoint: string): boolean {
  if (endpoint.includes("?")) return false;
  try {
    const url = new URL(endpoint);
    return url.username === "" && url.password === "";
  } catch {
    return true;
  }
}

const fields = {
  name: z.string().trim().min(1).max(MCP_SERVER_NAME_MAX_LENGTH),
  transport: z.enum(MCP_TRANSPORTS),
  // Checked against MCP_ORIGINS after parsing.
  endpoint: z
    .string()
    .max(MCP_ENDPOINT_MAX_LENGTH)
    .refine(carriesNoCredentials, "an endpoint has no user name, password or query: credentials go in a secret"),
  enabled: z.boolean(),
  memberCredentialHeader: McpSecretHeaderSchema.nullable().optional(),
};

const SECRET_PAIR_MESSAGE = "secretId and secretHeader come together";

// strict(): id, revision and owner come from the server, never from the body.
export const CreateMcpServerBodySchema = z
  .object({
    slug: McpServerSlugSchema,
    ...fields,
    enabled: fields.enabled.optional(),
    secretId: SecretIdSchema.optional(),
    secretHeader: McpSecretHeaderSchema.optional(),
  })
  .strict()
  .refine((body) => (body.secretId === undefined) === (body.secretHeader === undefined), { message: SECRET_PAIR_MESSAGE });
export type CreateMcpServerBody = z.infer<typeof CreateMcpServerBodySchema>;

/** The slug stays: policy rules and tool names are written with it. Null secret fields remove the secret. */
export const UpdateMcpServerBodySchema = z
  .object({
    ...fields,
    secretId: SecretIdSchema.nullable(),
    secretHeader: McpSecretHeaderSchema.nullable(),
    shareOwnerCredential: z.boolean().optional(),
  })
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: "no fields to update" })
  .refine(
    ({ secretId, secretHeader }) =>
      secretId === undefined || secretHeader === undefined ? secretId === secretHeader : (secretId === null) === (secretHeader === null),
    { message: SECRET_PAIR_MESSAGE },
  );
export type UpdateMcpServerBody = z.infer<typeof UpdateMcpServerBodySchema>;

export const McpServerSchema = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  name: z.string(),
  transport: z.enum(MCP_TRANSPORTS),
  endpoint: z.string(),
  enabled: z.boolean(),
  revision: z.number().int().positive(),
  /** Which secret is sent and on which header; never its value. */
  secretId: z.string().uuid().nullable(),
  secretHeader: z.string().nullable(),
  memberCredentialHeader: z.string().nullable().optional(),
  shareOwnerCredential: z.boolean().optional(),
  hasOwnConfiguredSecret: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type McpServer = z.infer<typeof McpServerSchema>;

/** Why a tool a server lists is not offered (adapters McpDroppedTool). */
export const MCP_DROPPED_REASONS = ["invalid_name", "name_too_long", "duplicate_name", "tool_limit", "invalid_schema"] as const;

/**
 * What a server answered when its owner tested it. `failure` is a fixed code, never the server's text;
 * tool names (the server's own, as grants name them) and descriptions are the server's: data to show.
 */
export const McpServerTestSchema = z.object({
  failure: z.string().nullable(),
  tools: z.array(z.object({ name: z.string(), description: z.string(), readOnly: z.boolean() })),
  /** `tool` is null for tools on pages never read. */
  dropped: z.array(z.object({ tool: z.string().nullable(), reason: z.enum(MCP_DROPPED_REASONS) })),
});
export type McpServerTest = z.infer<typeof McpServerTestSchema>;

/** What a bot may use of a server: every tool it lists, or the ones named (by the server's own names). */
export const BotMcpGrantBodySchema = z
  .object({
    allowAllTools: z.boolean(),
    allowedTools: z
      .array(z.string().regex(/^[A-Za-z0-9_-]+$/).max(MCP_TOOL_NAME_MAX_LENGTH))
      .max(MCP_ALLOWED_TOOLS_MAX),
  })
  .strict()
  .refine((body) => !body.allowAllTools || body.allowedTools.length === 0, {
    message: "allowedTools must be empty when allowAllTools is true",
  });
export type BotMcpGrantBody = z.infer<typeof BotMcpGrantBodySchema>;

export const BotMcpGrantSchema = z.object({
  serverId: z.string().uuid(),
  allowAllTools: z.boolean(),
  allowedTools: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BotMcpGrant = z.infer<typeof BotMcpGrantSchema>;

const McpCredentialInput = RotateSecretBodySchema.extend({ serverRevision: z.number().int().positive() });
export type ConnectMcpCredentialBody = z.infer<typeof McpCredentialInput>;
// Never include submitted keys or values in validation errors.
export const ConnectMcpCredentialBodySchema = z.custom<ConnectMcpCredentialBody>(
  (body) => McpCredentialInput.safeParse(body).success,
  "a valid MCP credential and server revision are required",
);

/** Only the signed-in person's connection metadata is exposed. */
export const McpCredentialStatusSchema = z.object({
  serverId: z.string().uuid(),
  serverRevision: z.number().int().positive(),
  name: z.string(),
  enabled: z.boolean(),
  connected: z.boolean(),
  configuredCredentialAvailable: z.boolean(),
}).strict();
export type McpCredentialStatus = z.infer<typeof McpCredentialStatusSchema>;
export const McpCredentialsResponseSchema = z.object({ connections: z.array(McpCredentialStatusSchema) });

export const McpServersResponseSchema = z.object({ servers: z.array(McpServerSchema) });
export const McpServerResponseSchema = z.object({ server: McpServerSchema });
export const BotMcpGrantsResponseSchema = z.object({ grants: z.array(BotMcpGrantSchema) });
export const BotMcpGrantResponseSchema = z.object({ grant: BotMcpGrantSchema });
