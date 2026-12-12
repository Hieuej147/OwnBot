// Adapted from Rakazo (packages/adapters/src/providers/computer/fake/fake-sandbox.ts), Apache-2.0. Modified by OwnBot contributors.
import {
  type CommandRequest,
  type ComputerRef,
  type AgentStdioSession,
  type ProcessEvent,
  type ProvisionRequest,
  type SandboxContext,
  type SandboxProvider,
  SandboxRequestError,
  SandboxUnavailableError,
} from "@ownbot/adapter-kit";
import { ARTIFACT_MAX_BYTES, type FileEntry, SANDBOX_LIST_MAX_ENTRIES, relativePathProblem } from "@ownbot/adapter-kit";

/** What a fake command does: the events it yields, in order; it may wait on the test's gates. */
export type FakeCommand = (request: CommandRequest, context: SandboxContext) => AsyncIterable<ProcessEvent>;

/** One call the fake provider got, for tests: never a token, only what a provider sees. */
export interface FakeSandboxCall {
  method: "provision" | "prepare" | "execute" | "openAgentStdio" | "listFiles" | "readFile" | "writeFile" | "readFileBytes" | "writeFileBytes" | "stop";
  botId: string;
  generation: number;
  detail?: unknown;
}

/**
 * An in-memory sandbox for tests and CI without Docker (rakazo fake-sandbox.ts): a workspace map
 * per owner and bot, commands played by `command` (no host shell, ever), and the calls recorded.
 */
export class FakeSandboxProvider implements SandboxProvider {
  readonly kind = "fake" as const;
  readonly calls: FakeSandboxCall[] = [];
  private readonly workspaces = new Map<string, Map<string, string>>();
  private readonly binaryWorkspaces = new Map<string, Map<string, Uint8Array>>();
  private readonly running = new Set<string>();

  /** What an agent-profile computer runs for openAgentStdio; unset, it is unavailable. */
  agentStdio?: (request: { profile: string; args?: string[]; relay?: boolean }, context: SandboxContext) => Promise<AgentStdioSession>;

  constructor(private readonly command: FakeCommand = async function* () {
    yield { type: "exit", code: 0, timedOut: false, truncated: false, clean: true };
  }) {}

  private workspace(providerRef: string): Map<string, string> {
    let files = this.workspaces.get(providerRef);
    if (!files) {
      files = new Map();
      this.workspaces.set(providerRef, files);
    }
    return files;
  }

  private checkPath(path: string): void {
    if (relativePathProblem(path) !== null) throw new SandboxRequestError("path_refused");
  }

  private binaryWorkspace(providerRef: string): Map<string, Uint8Array> {
    let files = this.binaryWorkspaces.get(providerRef);
    if (!files) {
      files = new Map();
      this.binaryWorkspaces.set(providerRef, files);
    }
    return files;
  }

  private bytes(providerRef: string, path: string): Uint8Array {
    const binary = this.binaryWorkspace(providerRef).get(path);
    if (binary) return binary;
    const text = this.workspace(providerRef).get(path);
    if (text === undefined) throw new SandboxRequestError("not_found");
    return Buffer.from(text);
  }

  /** The bot's workspace, for tests. */
  files(botId: string): ReadonlyMap<string, string> {
    return this.workspace(`fake-${botId}`);
  }

  binaryFiles(botId: string): ReadonlyMap<string, Uint8Array> {
    return this.binaryWorkspace(`fake-${botId}`);
  }

  isRunning(botId: string, generation: number): boolean {
    return this.running.has(`fake-${botId}:${generation}`);
  }

  async provision(request: ProvisionRequest): Promise<ComputerRef> {
    // The egress policy the supervisor would get: tests check what the lifecycle sends.
    this.calls.push({ method: "provision", botId: request.botId, generation: request.generation, detail: { egress: request.egress, profile: request.profile, agentProvider: request.agentProvider } });
    const providerRef = request.sharedWorkspace ? `fake-${request.botId}-${request.ownerKey}` : `fake-${request.botId}`;
    const key = `${providerRef}:${request.generation}`;
    const fresh = !this.running.has(key);
    this.running.add(key);
    return { id: "", botId: request.botId, kind: "fake", providerRef, generation: request.generation, fresh };
  }

  async prepare(computer: ComputerRef): Promise<void> {
    this.calls.push({ method: "prepare", botId: computer.botId, generation: computer.generation });
  }

  async *execute(computer: ComputerRef, request: CommandRequest, _permit: unknown, context: SandboxContext): AsyncIterable<ProcessEvent> {
    this.calls.push({ method: "execute", botId: computer.botId, generation: computer.generation, detail: { command: request.command, cwd: request.cwd } });
    if (request.cwd !== undefined) this.checkPath(request.cwd);
    yield* this.command(request, context);
  }

  async openAgentStdio(computer: ComputerRef, request: { profile: string; cwd?: string; args?: string[]; relay?: boolean }, _permit: unknown, context: SandboxContext): Promise<AgentStdioSession> {
    this.calls.push({ method: "openAgentStdio", botId: computer.botId, generation: computer.generation, detail: { profile: request.profile, args: request.args, relay: request.relay } });
    if (!this.agentStdio) throw new SandboxUnavailableError();
    return this.agentStdio(request, context);
  }

  async listFiles(computer: ComputerRef, path: string): Promise<{ entries: FileEntry[]; truncated: boolean }> {
    this.calls.push({ method: "listFiles", botId: computer.botId, generation: computer.generation, detail: { path } });
    this.checkPath(path);
    const prefix = path === "." ? "" : `${path.replace(/\/$/, "")}/`;
    const entries = [...new Map([
      ...[...this.workspace(computer.providerRef)].map(([name, content]) => [name, Buffer.byteLength(content)] as const),
      ...[...this.binaryWorkspace(computer.providerRef)].map(([name, content]) => [name, content.length] as const),
    ])]
      .filter(([name]) => name.startsWith(prefix))
      .map(([name, size]): FileEntry => ({ path: name, type: "file", size }))
      .sort((a, b) => a.path.localeCompare(b.path));
    return { entries: entries.slice(0, SANDBOX_LIST_MAX_ENTRIES), truncated: entries.length > SANDBOX_LIST_MAX_ENTRIES };
  }

  async readFile(computer: ComputerRef, path: string, options: { maxBytes: number }): Promise<{ content: string; truncated: boolean }> {
    this.calls.push({ method: "readFile", botId: computer.botId, generation: computer.generation, detail: { path } });
    this.checkPath(path);
    const bytes = this.bytes(computer.providerRef, path);
    const truncated = bytes.length > options.maxBytes;
    const prefix = bytes.subarray(0, options.maxBytes);
    if (prefix.includes(0)) throw new SandboxRequestError("binary_unsupported");
    try {
      return { content: new TextDecoder("utf-8", { fatal: true }).decode(prefix, { stream: truncated }), truncated };
    } catch {
      throw new SandboxRequestError("binary_unsupported");
    }
  }

  async writeFile(computer: ComputerRef, file: { path: string; content: string; append: boolean }): Promise<{ bytes: number }> {
    this.calls.push({ method: "writeFile", botId: computer.botId, generation: computer.generation, detail: { path: file.path, append: file.append } });
    this.checkPath(file.path);
    const files = this.workspace(computer.providerRef);
    const binary = this.binaryWorkspace(computer.providerRef);
    const prior = binary.get(file.path);
    if (file.append && prior) {
      binary.set(file.path, Buffer.concat([prior, Buffer.from(file.content)]));
      return { bytes: Buffer.byteLength(file.content) };
    }
    binary.delete(file.path);
    files.set(file.path, (file.append ? files.get(file.path) ?? "" : "") + file.content);
    return { bytes: Buffer.byteLength(file.content) };
  }

  async readFileBytes(computer: ComputerRef, path: string, { maxBytes }: { maxBytes: number }) {
    this.calls.push({ method: "readFileBytes", botId: computer.botId, generation: computer.generation, detail: { path } });
    this.checkPath(path);
    const bytes = Uint8Array.from(this.bytes(computer.providerRef, path));
    if (bytes.length > maxBytes) throw new SandboxRequestError("too_large");
    return { sizeBytes: bytes.length, stream: new ReadableStream<Uint8Array>({
      start(controller) { if (bytes.length) controller.enqueue(bytes); controller.close(); },
    }) };
  }

  async writeFileBytes(computer: ComputerRef, { path, bytes, sizeBytes }: { path: string; bytes: AsyncIterable<Uint8Array>; sizeBytes: number }) {
    this.calls.push({ method: "writeFileBytes", botId: computer.botId, generation: computer.generation, detail: { path } });
    this.checkPath(path);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) throw new SandboxRequestError("invalid_request");
    if (sizeBytes > ARTIFACT_MAX_BYTES) throw new SandboxRequestError("too_large");
    const files = this.binaryWorkspace(computer.providerRef);
    if (files.has(path) || this.workspace(computer.providerRef).has(path)) throw new SandboxRequestError("already_exists");
    const content = new Uint8Array(sizeBytes);
    files.set(path, content);
    let offset = 0;
    for await (const chunk of bytes) {
      if (offset + chunk.length > sizeBytes) throw new SandboxRequestError("too_large");
      content.set(chunk, offset);
      offset += chunk.length;
    }
    if (offset !== sizeBytes) throw new SandboxRequestError("failed");
    return { bytes: sizeBytes };
  }

  async stop(computer: Pick<ComputerRef, "botId" | "providerRef" | "generation">): Promise<void> {
    this.calls.push({ method: "stop", botId: computer.botId, generation: computer.generation });
    this.running.delete(`${computer.providerRef}:${computer.generation}`);
  }
}
