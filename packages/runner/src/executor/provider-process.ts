import { AgentStdioError, type AgentStdioSession, AGENT_STDIO_MAX_CHUNK, type ProviderProcess, SandboxRequestError } from "@ownbot/adapter-kit";
import type { openModelGateway } from "./model-gateway.ts";
import { modelRelay } from "./model-relay.ts";
import { AGENT_RELAY_RESPONSE_MAX_BYTES, type AgentStdioOutput } from "@ownbot/contracts";

/** Answers the CLI's MCP HTTP exchanges (the run's bridge); its token is added by the caller. */
export type RelayHandler = (request: Request) => Promise<Response>;

/** `clean` is absent when the connection ended before the computer reported the exit. */
type ProviderExit = { code: number | null; clean?: boolean; failure?: AgentStdioError | SandboxRequestError };

/** A byte queue one reader drains; `end` finishes it, `fail` makes the reader throw. */
function channel() {
  const queue: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  let done = false;
  let error: unknown;
  const notify = () => { wake?.(); wake = undefined; };
  return {
    push(chunk: Uint8Array) { queue.push(chunk); notify(); },
    end() { done = true; notify(); },
    fail(reason: unknown) { error = reason; done = true; notify(); },
    async *read(): AsyncGenerator<Uint8Array> {
      for (;;) {
        const next = queue.shift();
        if (next) { yield next; continue; }
        if (error !== undefined) throw error;
        if (done) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    },
  };
}

const RELAYED = ["content-type", "mcp-session-id", "mcp-protocol-version"] as const;

/** One relayed exchange: the bridge's answer, or 502 when it is too large to carry back. */
async function relayOnce(stdio: AgentStdioSession, handler: RelayHandler, frame: Extract<AgentStdioOutput, { type: "mcp_request" }>) {
  let response: Response;
  try {
    response = await handler(new Request(frame.namespace ? `http://ownbot.relay/mcp/${frame.namespace}` : "http://ownbot.relay/mcp", {
      method: frame.method, headers: frame.headers,
      ...(frame.body ? { body: Buffer.from(frame.body, "base64") } : {}),
    }));
  } catch {
    response = new Response(null, { status: 502 });
  }
  const body = Buffer.from(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
  const headers = Object.fromEntries(RELAYED.flatMap((name) => {
    const value = response.headers.get(name);
    return value && value.length <= 1024 ? [[name, value]] : [];
  }));
  const fits = body.length <= AGENT_RELAY_RESPONSE_MAX_BYTES;
  await stdio.answerRelay({
    type: "mcp_response", id: frame.id, status: fits ? response.status : 502, headers: fits ? headers : {},
    ...(fits && body.length ? { body: body.toString("base64") } : {}),
  });
}

/**
 * The CLI of an agent stdio session as a process: stdout and stderr as byte streams, stdin in
 * chunks the channel accepts, and its exit. stderr nobody reads is dropped, never buffered whole.
 * With a relay handler, the session's relay is announced first and each MCP exchange is answered.
 */
export async function openProviderProcess(stdio: AgentStdioSession, relay?: RelayHandler, forwardModel?: Awaited<ReturnType<typeof openModelGateway>>["forward"]): Promise<ProviderProcess & { result: Promise<ProviderExit> }> {
  const inference = forwardModel && modelRelay(stdio, forwardModel);
  const stdout = channel();
  const stderr = channel();
  let stderrRead = false;
  let announce!: (value: { url: string; token: string } | undefined) => void;
  const announced = new Promise<{ url: string; token: string } | undefined>((resolve) => { announce = resolve; });
  let authStatus!: (value: boolean) => void;
  const hasSignInFile = new Promise<boolean>((resolve) => { authStatus = resolve; });
  let failure: unknown;
  let closing = false;
  const result = (async () => {
    let exit: ProviderExit = { code: null };
    try {
      for await (const frame of stdio.events) {
        if (frame.type === "exit") {
          exit = { code: frame.code, clean: frame.clean };
          if (frame.failure || frame.code !== 0) failure = new AgentStdioError(frame.failure ?? "process_exited", frame);
        } else if (frame.type === "auth_status") authStatus(frame.hasSignInFile);
        else if (frame.type === "relay") announce({ url: `http://127.0.0.1:${frame.port}/mcp`, token: frame.token });
        else if (frame.type === "mcp_request") {
          if (relay) void relayOnce(stdio, relay, frame).catch(() => {});
        } else if (frame.type === "model_request" || frame.type === "model_ack" || frame.type === "model_cancel") {
          if (inference) inference.accept(frame);
          else stdio.stop();
        } else if (frame.type === "stdout") {
          authStatus(false); // An older computer or a provider without a configured sign-in file.
          stdout.push(Buffer.from(frame.data, "base64"));
        } else if (stderrRead) stderr.push(Buffer.from(frame.data, "base64"));
      }
    } catch (error) {
      failure = error;
    } finally {
      inference?.close();
    }
    if (failure !== undefined) stdout.fail(failure);
    else stdout.end();
    stderr.end();
    announce(undefined);
    authStatus(false);
    if (failure instanceof SandboxRequestError || (failure instanceof AgentStdioError && (!closing || failure.reason !== "process_exited"))) {
      return { ...exit, failure };
    }
    return exit;
  })();
  const endpoint = relay ? await announced : undefined;
  if (relay && !endpoint) {
    stdio.stop();
    throw failure ?? new AgentStdioError("relay_missing");
  }
  return {
    stdout: stdout.read(),
    stderr: { [Symbol.asyncIterator]: () => { stderrRead = true; return stderr.read(); } },
    async write(data) {
      const bytes = typeof data === "string" ? Buffer.from(data) : data;
      for (let offset = 0; offset < bytes.length; offset += AGENT_STDIO_MAX_CHUNK) {
        await stdio.writeStdin(bytes.subarray(offset, offset + AGENT_STDIO_MAX_CHUNK));
      }
    },
    end: () => { closing = true; return stdio.closeStdin(); },
    exited: result.then(({ code }) => code),
    hasSignInFile,
    kill: () => { closing = true; stdio.stop(); },
    result,
    ...(endpoint ? { relay: endpoint } : {}),
  };
}
