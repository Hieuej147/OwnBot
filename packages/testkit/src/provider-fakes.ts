import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type { AgentStdioSession, ProviderLaunch, ProviderProcess, ProviderTools } from "@ownbot/adapter-kit";
import type { AgentRelayResponse, AgentStdioOutput } from "@ownbot/contracts";
import { type RelayHandler, openProviderProcess } from "@ownbot/runner/executor/provider-process.ts";

/**
 * The computer's MCP relay (apps/agent-computer openMcpRelay), passed in by the test: testkit's
 * shared helpers may not import the agent computer.
 */
export type OpenRelay = (send: (request: Extract<AgentStdioOutput, { type: "mcp_request" }>) => Promise<void>) => Promise<{
  port: number; token: string; answer(response: AgentRelayResponse): void; close(): void;
}>;

/** The fake CLI of a provider (src/fixtures/provider-fakes/<name>.mjs). */
export function fakeProviderCli(name: string): string {
  return fileURLToPath(new URL(`./fixtures/provider-fakes/${name}.mjs`, import.meta.url));
}

/** A fake CLI on the actual wire protocol without child-process pipes or a network listener. */
export function memoryProviderProcess(connect: (send: (message: Record<string, unknown>) => void) => (message: Record<string, unknown>) => void): ProviderProcess {
  const stdout = new PassThrough();
  const exited = new Promise<number>((resolve) => stdout.once("end", () => resolve(0)));
  const receive = connect((message) => { stdout.write(JSON.stringify(message) + "\n"); });
  const decoder = new TextDecoder();
  let input = "";
  return {
    stdout,
    stderr: new PassThrough(),
    exited,
    async write(data) {
      input += typeof data === "string" ? data : decoder.decode(data, { stream: true });
      const lines = input.split("\n");
      input = lines.pop()!;
      for (const line of lines) if (line.trim()) receive(JSON.parse(line));
    },
    async end() { stdout.end(); },
    kill() { stdout.end(); },
  };
}

/**
 * Launches a fake provider CLI as a local child (the sandbox's stdio channel in tests): the
 * adapter's arguments are passed through, the environment is only PATH and the log file; with
 * `relay`, MCP exchanges of the CLI go to that handler.
 */
export function localLaunch(script: string, log: string, relay?: { handler: RelayHandler; open: OpenRelay }): ProviderLaunch & { launches: string[][] } {
  const launches: string[][] = [];
  const launch = async (args: string[], signal: AbortSignal, options?: { relay?: boolean }) => {
    launches.push(args);
    // With a relay, the production path: the computer's frames and the worker's process wrapper.
    if (options?.relay) {
      if (!relay) throw new Error("this launch has no relay handler");
      const stdio = await localAgentStdio(script, log, relay.open)({ args, relay: true });
      signal.addEventListener("abort", () => stdio.stop(), { once: true });
      return openProviderProcess(stdio, relay.handler);
    }
    const child = spawn(process.execPath, [script, ...args], {
      stdio: "pipe", signal, env: { PATH: process.env.PATH ?? "", FAKE_PROVIDER_LOG: log },
    });
    child.on("error", () => {});
    const exited = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
    return {
      stdout: child.stdout,
      stderr: child.stderr,
      write: (data: Uint8Array | string) => new Promise<void>((resolve, reject) => child.stdin.write(data, (error) => error ? reject(error) : resolve())),
      end: async () => { child.stdin.end(); },
      exited,
      kill: () => { child.kill("SIGKILL"); },
    };
  };
  return Object.assign(launch, { launches });
}

/** OwnBot tools for adapter tests: one get_current_time tool whose calls are recorded. */
export function recordingTools(): ProviderTools & { calls: Array<[string, unknown]> } {
  const calls: Array<[string, unknown]> = [];
  return {
    calls,
    list: [{ name: "get_current_time", description: "The time.", inputSchema: { type: "object", properties: {} } }],
    async call(name, args) {
      calls.push([name, args]);
      return { text: "12:00", error: false };
    },
    mcp: { token: "test-token", request: async () => new Response(null, { status: 404 }) },
  };
}


/**
 * A fake provider CLI behind the agent stdio channel (FakeSandboxProvider.agentStdio): the frames
 * the computer would send, from a local child that gets only the arguments, and with `relay` the
 * computer's own MCP relay (apps/agent-computer) on loopback.
 */
export function localAgentStdio(script: string, log: string, openRelay?: OpenRelay) {
  return async (request: { args?: string[]; relay?: boolean }): Promise<AgentStdioSession> => {
    const frames: AgentStdioOutput[] = [];
    let wake: (() => void) | undefined;
    let done = false;
    const push = (frame: AgentStdioOutput) => { frames.push(frame); wake?.(); wake = undefined; };
    if (request.relay && !openRelay) throw new Error("this computer has no relay");
    const relay = request.relay ? await openRelay!(async (call) => push(call)) : undefined;
    if (relay) push({ type: "relay", port: relay.port, token: relay.token });
    const child = spawn(process.execPath, [script, ...(request.args ?? [])], { stdio: "pipe", env: {
      PATH: process.env.PATH ?? "", FAKE_PROVIDER_LOG: log,
      // As the computer does (agent-stdio.ts): the relay is in the CLI's environment too.
      ...(relay ? { OWNBOT_MCP_URL: `http://127.0.0.1:${relay.port}/mcp`, OWNBOT_MCP_TOKEN: relay.token } : {}),
    } });
    child.on("error", () => {});
    child.stdout.on("data", (chunk: Buffer) => push({ type: "stdout", data: chunk.toString("base64") }));
    child.once("close", (code) => { relay?.close(); push({ type: "exit", code, clean: true }); done = true; });
    async function* events() {
      for (;;) {
        const frame = frames.shift();
        if (frame) { yield frame; if (frame.type === "exit") return; continue; }
        if (done) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    }
    return {
      events: events(),
      writeStdin: (data) => new Promise<void>((resolve, reject) => child.stdin.write(data, (error) => error ? reject(error) : resolve())),
      closeStdin: async () => { child.stdin.end(); },
      answerRelay: async (response) => { relay?.answer(response); },
      stop: () => { child.kill("SIGKILL"); },
    };
  };
}
