// Adapted from Rakazo (packages/adapter-kit/src/interfaces.ts), Apache-2.0. Modified by OwnBot contributors.
import type {
  ActionIntent,
  AuditDecisionSource,
  AuditEventType,
  AuditTarget,
  InitiatorKind,
  Policy,
  PolicyDecisionKind,
} from "@ownbot/contracts";

/**
 * Who acts and where, decided by the server from the way in — never read from a request body.
 * The actor id comes from the signed-in session (or the single user), never from a request field.
 */
export interface ActionScope {
  userId: string;
  botId: string;
  /** Null for an action outside any thread; a run id always comes with its thread id. */
  threadId: string | null;
  runId: string | null;
  initiator: InitiatorKind;
}

/** One audit_events row: names and ids only, never arguments, results or error messages. */
export interface AuditRecord {
  userId: string;
  botId: string;
  threadId: string | null;
  runId: string | null;
  initiatorKind: InitiatorKind;
  eventType: AuditEventType;
  action: string;
  intent: ActionIntent;
  decision: PolicyDecisionKind;
  decisionSource: AuditDecisionSource;
  ruleId: string | null;
  ruleLabel: string | null;
  /** Why, in words (PolicyDecision.reason); null where no policy decided. */
  reason: string | null;
  /** A Boundaries rule that matched in Trial mode; the action went on. */
  trialRuleId: string | null;
  trialRuleLabel: string | null;
  carriedOut: boolean;
  /** action.failed: the id of the action's action.decided row. */
  decidedEventId: string | null;
  errorName: string | null;
  /** The model's tool call this action answers; null for an action no tool call asked for. */
  toolCallId: string | null;
  /** What the action acts on, as the server describes it (AuditTargetSchema). */
  target: AuditTarget;
}

export interface AuditStore {
  /** Appends one row; resolves with its id only once the row is committed. */
  append(record: AuditRecord): Promise<{ id: string }>;
}

export interface PolicySource {
  /** Everything that decides one bot's actions (Boundaries, team and personal rules, settings). */
  load(scope: { userId: string; botId: string }): Promise<Policy>;
}

declare const actionPermitBrand: unique symbol;

/**
 * Proof that the gateway decided "allow" for one action and committed its audit row. Opaque: the
 * brand has no runtime value, so only a cast can produce one, and only apps/server/src/gateway/
 * may cast (architecture test). Every effectful function takes a permit, so calling one without
 * the gateway does not typecheck; at runtime ActionGateway.redeem accepts a permit once.
 */
export interface ActionPermit {
  readonly [actionPermitBrand]: true;
  /** The action.decided row that allowed this action. */
  readonly auditId: string;
}

/** An action the gateway may run: the canonical tool name, its intent, and its effect. */
export interface GovernedAction<TArgs, TResult> {
  tool: string;
  intent: ActionIntent;
  /** The model's tool call asking for it; null when no tool call did. */
  toolCallId: string | null;
  /** What it acts on, described by the server from the run (never taken from the model as is). */
  target: AuditTarget;
  /** Handed to `execute` as is: the gateway decides on the object that runs, and never stores it. */
  args: TArgs;
  /** run_command: the command line, for Boundaries rules (`command`); never recorded. */
  command?: string;
  /** Original path for policy matching when the audit target was redacted. */
  policyPath?: string;
  /** The provider will execute this tool after the permission check. */
  nativeProviderTool?: true | "internal";
  /**
   * A person approved this very call (its action.approved row): an "ask" now runs, recorded as
   * allow from "approval". A deny or a hand-off still stands; the server sets it from its own records
   * only.
   */
  approval?: { auditId: string };
  /** Resolve the immutable target of a proposal after policy permits considering it. */
  prepareTarget?(): Promise<AuditTarget>;
  execute(args: TArgs, permit: ActionPermit): Promise<TResult>;
}

export type GovernOutcome<TResult> =
  | { status: "completed"; auditId: string; result: TResult }
  /** The policy says ask: nothing ran; the person's answer comes with a new run (GovernedAction.approval). */
  | { status: "approval_required"; auditId: string }
  /** The person does it themselves: nothing ran, and nothing will; `reason` says why. */
  | { status: "hand_off_required"; auditId: string; reason: string };

export type ActionCheck = Pick<GovernedAction<unknown, unknown>, "tool" | "intent" | "toolCallId" | "target" | "args" | "command" | "policyPath" | "nativeProviderTool">;

export interface ActionGateway {
  /** Whether a rich UI call can publish a transient preview without an approval or review. */
  allowsPreview?(scope: ActionScope, tool: string): Promise<boolean>;
  /** Checks an auto-run native step. Only vetoes are audited, and a hand-off carries its decision and reason. */
  check(scope: ActionScope, action: ActionCheck): Promise<boolean | Extract<GovernOutcome<never>, { status: "hand_off_required" }>>;
  /**
   * Decides, audits (committed before anything runs), then runs the action only on "allow".
   * A refusal throws; an execution error is audited and rethrown as is.
   */
  govern<TArgs, TResult>(
    scope: ActionScope,
    action: GovernedAction<TArgs, TResult>,
  ): Promise<GovernOutcome<TResult>>;
  /**
   * Records the refusal of a tool call that names no tool the server has: always denied, before
   * any policy is read, with nothing to run. Resolves once the row is committed.
   */
  refuseUnknownTool(scope: ActionScope, call: { tool: string; toolCallId: string }): Promise<{ auditId: string }>;
  /**
   * Called by effectful code with the permit it was handed: throws unless this gateway issued the
   * permit, it was not redeemed yet, and its action is still running.
   */
  redeem(permit: ActionPermit): void;
}

/** What may be said about a secret. */
export interface SecretMetadata {
  id: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * A user's secrets, after rakazo adapter-kit/src/interfaces.ts:307-320, scoped by user:
 * `load` and `delete` take (user, id) where rakazo takes a ref, because every read is the user's.
 * `userId` comes from authentication, never from a body. An id that is malformed, unknown or another
 * user's fails the same way. `load` is for the server's request path only; nothing else returns a value.
 * `rotate` and `list` have no equivalent on rakazo's port, where its persistence layer does them.
 * Rakazo's `onChange` and `close` are left out: a server's revision does the invalidating, and there
 * is no cache or remote connection to close.
 */
export interface SecretStore {
  describe(): AdapterDescriptor<{ rotate: boolean; degraded?: boolean }>;
  /** Checks the configured key against the database; throws when it cannot serve it. */
  start(): Promise<void>;
  put(value: string, scope: { userId: string; name: string }): Promise<SecretMetadata>;
  load(scope: { userId: string; id: string }): Promise<string>;
  rotate(input: { userId: string; id: string; value: string }): Promise<SecretMetadata>;
  delete(scope: { userId: string; id: string }): Promise<void>;
  list(scope: { userId: string }): Promise<SecretMetadata[]>;
  redact(value: string): string;
}

export interface AdapterDescriptor<TCapabilities> {
  id: string;
  contractVersion: string;
  adapterVersion: string;
  capabilities: TCapabilities;
}

/** Where sealed secrets live: rows scoped by (user, id). Never sees a value or a key. */
export interface SecretRecordStore {
  create(record: { ciphertext: string; id: string; userId: string; name: string }): Promise<{ status: "created"; secret: SecretMetadata } | { status: "limit" | "name_taken" }>;
  get(scope: { userId: string; id: string }): Promise<{ ciphertext: string; id: string; userId: string } | undefined>;
  /** Replaces the value and counts a revision on every server referencing it, atomically. */
  rotate(record: { ciphertext: string; id: string; userId: string }): Promise<SecretMetadata | undefined>;
  remove(scope: { userId: string; id: string }): Promise<"deleted" | "in_use" | "not_found">;
  list(scope: { userId: string }): Promise<SecretMetadata[]>;
  /** Across users, startup only. */
  hasAny(): Promise<boolean>;
  canary(): Promise<string | undefined>;
  /** False when the record already exists. */
  addCanary(ciphertext: string): Promise<boolean>;
}

/** A tool a connector offers. Its text comes from the remote: data, never instructions. */
export interface ConnectorTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** What the remote declares; it never relaxes a policy on its own. */
  readOnly?: boolean;
  /** In-process routing; never shown to the model. */
  route?: ConnectorRoute;
}

export interface ConnectorRoute {
  connectorId: "mcp" | "composio";
  resourceId?: string;
  resourceRevision?: number;
  credentialRevision?: string;
  toolName: string;
  catalogGroup?: string;
}

export interface ConnectorCall {
  tool: string;
  args: Record<string, unknown>;
  route?: ConnectorRoute;
}

export interface ConnectorContext {
  userId: string;
  botId: string;
  signal: AbortSignal;
}

/** A failure message is written by the connector, never by the remote. */
export type ConnectorResult =
  | { ok: true; data: unknown }
  /** `refused`: the call never left, because it is not authorized now. */
  | { ok: false; message: string; refused?: true };

/**
 * The account side of a managed connector (rakazo ComposioProvider begin/complete/revoke). `userId`
 * comes from authentication, never from a request. Failures carry fixed codes: what a provider sends
 * back may hold a session URI or a key.
 */
export interface ManagedConnectorAccounts {
  /** Starts an authorization: the link the person opens. Without a callback the provider ends the flow on its own page. */
  beginConnect(input: { userId: string; toolkit: string; callbackUrl?: string; signal: AbortSignal }): Promise<{ redirectUrl: string }>;
  /** The user's active accounts on this toolkit, as the provider lists them, with when each was made. */
  listActiveAccounts(input: { userId: string; toolkit: string; signal: AbortSignal }): Promise<Array<{ id: string; createdAt: Date }>>;
  /** Redeems the single-use session URI the provider's verifier redirect carried. */
  completeConnect(input: { userId: string; sessionUri: string; signal: AbortSignal }): Promise<{ connectedAccountId: string; toolkit: string }>;
  /** Whether the provider lists this account as this user's, active, on this toolkit. */
  accountIsActive(input: { userId: string; toolkit: string; connectedAccountId: string; signal: AbortSignal }): Promise<boolean>;
  /** Deletes the account at the provider; one already gone counts as deleted. */
  deleteAccount(input: { connectedAccountId: string; signal: AbortSignal }): Promise<void>;
  /** Display name and logo URL of each of these apps the provider knows (rakazo ManagedConnectorProvider.catalog). */
  describeToolkits(input: { slugs: readonly string[]; signal: AbortSignal }): Promise<ConnectorCatalogItem[]>;
}

/** One app of a managed connector's catalog; an unknown slug is left out. */
export interface ConnectorCatalogItem { slug: string; name: string; logo: string | null }

export interface ConnectorProvider {
  discoverTools(context: ConnectorContext): Promise<ConnectorTool[]>;
  /** Resolves a lazy catalog call to the authorized tool it names, before the gateway decides. */
  resolveCall?(call: ConnectorCall, context: ConnectorContext): Promise<{ call: ConnectorCall; tool: ConnectorTool } | undefined>;
  execute(call: ConnectorCall, permit: ActionPermit, context: ConnectorContext): Promise<ConnectorResult>;
}
