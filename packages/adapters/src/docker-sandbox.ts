import {
  type AgentStdioLaunch, type CommandRequest, type ComputerRef, type ProvisionRequest, type SandboxContext, type SandboxProvider,
  SandboxInUseError, SandboxRequestError, SandboxUnavailableError,
  type DesktopDispatch, type EnsureResponse, EnsureResponseSchema, CommandJobStatusSchema,
  InventoryEntrySchema, SupervisorErrorSchema, type ProviderUsageWindow, type StopRequest,
  type SupervisorJobRequest, type WorkspaceRequest, WORKSPACE_OPERATION_TIMEOUT_MS, signSupervisorRequest,
} from "@ownbot/adapter-kit";
import { ManagedComputerClient, readBounded, RESPONSE_MAX_BYTES } from "./managed-computer-client.ts";
import { supervisorConnector } from "./supervisor-tunnel.ts";

export { signAuthority } from "./managed-computer-client.ts";

/** Separate request timeouts for provisioning, stopping, and file operations. */
const ENSURE_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 25_000;
export interface DockerSandboxOptions {
  /** The supervisor's base URL: loopback only. */
  supervisorUrl: string;
  supervisorToken: string;
  /** For tests: the fetch to use. */
  fetch?: typeof globalThis.fetch;
  /** Compose: reach computers through the supervisor, because this process cannot route to their bridges. */
  computerTunnel?: boolean;
}

/** Whether `url` is http on a loopback address without credentials, as required for the supervisor's local API. */
export function isLoopbackHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(parsed.hostname) && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

/**
 * The Docker sandbox: the supervisor (loopback, SUPERVISOR_TOKEN) ensures and
 * stops a bot's computer; shell and files go straight to that computer's API on its private
 * address with the generation's COMPUTER_TOKEN, each request carrying the operation's signed
 * authority. No Docker socket here. Tokens and endpoints stay in this process: never in a
 * ComputerRef, a log or the database. Any transport or parse failure is SandboxUnavailableError;
 * a computer refusal is SandboxRequestError with its fixed code.
 */
export class DockerSandboxProvider extends ManagedComputerClient implements SandboxProvider {
  readonly kind = "docker" as const;
  /** The last ensure of each computer generation: its endpoint and token. */
  private readonly computers = new Map<string, EnsureResponse & { webAccess: boolean }>();

  constructor(private readonly options: DockerSandboxOptions) {
    super(options.fetch ?? globalThis.fetch,
      options.computerTunnel ? supervisorConnector(options.supervisorUrl, options.supervisorToken) : undefined);
    if (!isLoopbackHttpUrl(options.supervisorUrl)) throw new Error("SANDBOX_SUPERVISOR_URL must be http on a loopback address");
    if (options.supervisorToken.length < 32) throw new Error("SANDBOX_SUPERVISOR_TOKEN must be at least 32 characters");
  }

  private key(providerRef: string, generation: number): string {
    return `${providerRef}:${generation}`;
  }

  private async supervisor(path: string, body: unknown, timeoutMs: number | undefined, signal: AbortSignal, signed = false): Promise<Response> {
    try {
      const json = JSON.stringify(body);
      return await this.fetch(new URL(path, this.options.supervisorUrl), {
        method: "POST",
        headers: { authorization: `Bearer ${this.options.supervisorToken}`, "content-type": "application/json",
          ...(signed ? { "x-ownbot-signature": signSupervisorRequest(this.options.supervisorToken, path, json) } : {}),
        },
        body: json,
        signal: timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        redirect: "error",
      });
    } catch {
      signal.throwIfAborted();
      throw new SandboxUnavailableError();
    }
  }

  async provision(request: ProvisionRequest, _permit: unknown, context: SandboxContext): Promise<ComputerRef> {
    const response = await this.supervisor(
      `/computers/${encodeURIComponent(request.botId)}/ensure`,
      { ownerKey: request.ownerKey, generation: request.generation, fence: request.fence, egress: request.egress,
        ...(request.profile ? { profile: request.profile } : {}), ...(request.agentProvider ? { agentProvider: request.agentProvider } : {}),
        ...(request.personalProviderHome ? { personalProviderHome: request.personalProviderHome } : {}),
        ...(request.agentVersion ? { agentVersion: request.agentVersion } : {}),
        ...(request.modelGateway ? { modelGateway: true } : {}),
        ...(request.memberComputer ? { memberComputer: true } : {}),
        ...(request.skills ? { skills: request.skills } : {}),
        ...(request.sharedWorkspace ? { sharedWorkspace: true } : {}), ...(request.teamKey ? { teamKey: request.teamKey } : {}),
        ...(request.teamShared ? { teamShared: true } : {}), ...(request.join ? { join: true } : {}) },
      ENSURE_TIMEOUT_MS,
      context.signal,
    );
    if (!response.ok) {
      const refusal = SupervisorErrorSchema.safeParse(this.json(await readBounded(response, 4096)));
      const code = refusal.success ? refusal.data.error : undefined;
      if (code === "busy") throw new SandboxInUseError();
      throw new SandboxUnavailableError(code === "egress_firewall_required" || code === "skills_snapshot_invalid" || code === "provider_config_invalid" || code === "provider_not_installed" || code === "provider_pin_not_installed" || code === "provider_private_only" ? code : undefined);
    }
    const parsed = EnsureResponseSchema.safeParse(this.json(await readBounded(response, RESPONSE_MAX_BYTES)));
    if (!parsed.success || parsed.data.generation !== request.generation) throw new SandboxUnavailableError();
    this.computers.set(this.key(parsed.data.providerRef, request.generation), { ...parsed.data, webAccess: request.egress.mode === "open" });
    const { providerRef, generation, fresh, agentVersion, sessionCapacity } = parsed.data;
    return { id: "", botId: request.botId, kind: "docker", providerRef, generation, fresh, sessionCapacity, ...(agentVersion ? { agentVersion } : {}) };
  }

  async exitedComputers(signal: AbortSignal) {
    const response = await this.fetch(new URL("/computers", this.options.supervisorUrl), {
      headers: { authorization: `Bearer ${this.options.supervisorToken}` }, redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new SandboxUnavailableError();
    }
    const body = this.json(await readBounded(response, RESPONSE_MAX_BYTES)) as { computers?: unknown } | null;
    const result = InventoryEntrySchema.array().safeParse(body?.computers);
    if (!result.success) throw new SandboxUnavailableError();
    return result.data.filter(({ state }) => state === "exited" || state === "dead");
  }

  protected known(computer: ComputerRef) {
    const ensured = this.computers.get(this.key(computer.providerRef, computer.generation));
    if (!ensured || ensured.providerRef !== computer.providerRef) throw new SandboxUnavailableError();
    return ensured;
  }

  async workspaceOperation(botId: string, request: WorkspaceRequest, signal: AbortSignal): Promise<Response> {
    const { action } = request.operation;
    const timeout = action === "list" || action === "preview" || action === "revisions" ? WORKSPACE_OPERATION_TIMEOUT_MS : undefined;
    const response = await this.supervisor(`/computers/${botId}/workspace`, request, timeout, signal, true);
    if (response.ok) return response;
    const result = SupervisorErrorSchema.safeParse(this.json(await readBounded(response, 4096)));
    const code = result.success && result.data.error;
    if (code === "busy" || code === "conflict") throw new SandboxInUseError();
    if (code === "not_found" || code === "too_large" || code === "insufficient_space") throw new SandboxRequestError(code);
    throw new SandboxUnavailableError(code === "backup_failed" ? code : undefined);
  }

  async startCommandJob(computer: ComputerRef, request: CommandRequest, _permit: unknown, context: SandboxContext) {
    return this.call(computer, "/jobs/start", { ...request }, CommandJobStatusSchema, context);
  }

  async commandJob(botId: string, request: SupervisorJobRequest, _permit: unknown, signal: AbortSignal) {
    const response = await this.supervisor(`/computers/${botId}/job`, request, 10_000, signal, true);
    if (response.status === 404 || response.status === 409) {
      await response.body?.cancel();
      throw new SandboxRequestError("not_found");
    }
    if (!response.ok) return this.refusal(response);
    const result = CommandJobStatusSchema.safeParse(this.json(await readBounded(response, RESPONSE_MAX_BYTES)));
    if (!result.success || result.data.jobId !== request.jobId) throw new SandboxUnavailableError();
    return result.data;
  }

  desktop(computer: ComputerRef, dispatch: DesktopDispatch, _permit: unknown, context: SandboxContext) {
    return this.dispatchDesktop(computer, dispatch, context, (route, envelope, timeout) =>
      this.supervisor(`/computers/${computer.botId}/${route}`, envelope, timeout, context.signal));
  }

  protected override reportAgentUsage(request: AgentStdioLaunch, report: { sessionStartedAt: number; windows: ProviderUsageWindow[] }) {
    const home = request.personalProviderHome;
    const path = `/providers/${home ? "personal/" : ""}${encodeURIComponent(request.profile)}/usage`;
    void this.supervisor(path, home ? { home, report } : report, 3000, AbortSignal.timeout(3000))
      .then((response) => response.body?.cancel()).catch(() => {});
  }

  async stop(computer: Pick<ComputerRef, "botId" | "providerRef" | "generation">, request: Omit<StopRequest, "generation">, signal: AbortSignal): Promise<void> {
    const response = await this.supervisor(
      `/computers/${encodeURIComponent(computer.botId)}/stop`,
      { ...request, generation: computer.generation },
      STOP_TIMEOUT_MS,
      signal,
    );
    if (response.status === 409) {
      const refusal = SupervisorErrorSchema.safeParse(this.json(await readBounded(response, 4096)));
      if (refusal.success && refusal.data.error === "busy") throw new SandboxInUseError();
    } else {
      await response.body?.cancel();
    }
    // Gone already is stopped.
    if (!response.ok && response.status !== 404) throw new SandboxUnavailableError();
    this.computers.delete(this.key(computer.providerRef, computer.generation));
  }
}
