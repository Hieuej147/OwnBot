import { randomUUID } from "node:crypto";
import {
  fileTransferIdle, USER_COMPUTER_INTERNAL_PATH, USER_COMPUTER_MAX_MESSAGE_BYTES, UserComputerFrameSchema,
  UserComputerInternalRequestSchema, type UserComputerDownloadFrame, type UserComputerFrame, type UserComputerWorkerRequest,
  type UserComputerRun, isUserComputerWindowRequest,
} from "@ownbot/contracts";
import {
  signUserComputerRequest, userComputerLines, USER_COMPUTER_SIGNATURE_HEADER,
} from "../../../packages/contracts/src/user-computer.node.ts";
import { UserComputerError, type UserComputerGateway } from "@ownbot/runner/services/user-computer-gateway.ts";

export function createHttpUserComputerGateway(apiUrl: string, key: string, send = fetch): UserComputerGateway {
  const url = new URL(USER_COMPUTER_INTERNAL_PATH, apiUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("OWNBOT_COMPUTER_API_URL must be an HTTP or HTTPS address without credentials");
  }

  async function* request(
    scope: UserComputerRun, computerId: string, command: UserComputerWorkerRequest | undefined, signal: AbortSignal,
    input?: AsyncIterable<UserComputerDownloadFrame>,
  ): AsyncGenerator<UserComputerFrame> {
    const header = JSON.stringify(UserComputerInternalRequestSchema.parse({
      nonce: randomUUID(),
      // Callers may hold a wider run scope; the signed header carries only these fields.
      scope: { userId: scope.userId, botId: scope.botId, threadId: scope.threadId, runId: scope.runId },
      computerId, request: command,
    }));
    if (Buffer.byteLength(header) > USER_COMPUTER_MAX_MESSAGE_BYTES) throw new UserComputerError("invalid_data");
    const close = new AbortController();
    const streaming = command && (command.type === "files.upload" || command.type === "files.download" ||
      command.type === "command.run" || command.type.startsWith("screen.") || isUserComputerWindowRequest(command));
    const idle = fileTransferIdle(AbortSignal.any([signal, close.signal]), streaming ? undefined : 20_000);
    async function* outgoing() {
      const encode = new TextEncoder();
      yield encode.encode(header + "\n");
      if (input) for await (const frame of input) {
        idle.progress();
        yield encode.encode(JSON.stringify(frame) + "\n");
      }
    }
    try {
      const options = {
        method: "POST", body: input ? streamOf(outgoing()) : header,
        signal: idle.signal, redirect: "error", ...(input ? { duplex: "half" } : {}),
        headers: {
          "content-type": input ? "application/x-ndjson" : "application/json",
          [USER_COMPUTER_SIGNATURE_HEADER]: signUserComputerRequest(key, USER_COMPUTER_INTERNAL_PATH, header),
        },
      } satisfies RequestInit & { duplex?: "half" };
      const response = await send(url, options);
      if (response.status === 404) {
        await response.body?.cancel();
        yield { type: "error", code: "offline" } as const;
        return;
      }
      if (!response.ok || !response.body || response.headers.get("content-type") !== "application/x-ndjson") {
        await response.body?.cancel();
        throw new UserComputerError("unavailable");
      }
      let received = false;
      for await (const line of userComputerLines(response.body, USER_COMPUTER_MAX_MESSAGE_BYTES, idle.signal)) {
        idle.progress();
        const frame = UserComputerFrameSchema.parse(JSON.parse(line));
        if (frame.type === "working") {
          if (command?.type === "command.run") yield frame;
          continue;
        }
        received = true;
        yield frame;
      }
      if (!received) throw new UserComputerError("unavailable");
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof UserComputerError) throw error;
      throw new UserComputerError(idle.signal.aborted ? "timeout" : "unavailable");
    } finally {
      close.abort();
      idle.close();
    }
  }

  return {
    request: (scope, computerId, command, signal, input) => request(scope, computerId, command, signal, input),
    async connected(scope, computerId, signal) {
      for await (const frame of request(scope, computerId, undefined, signal)) {
        if (frame.type === "error" && !["offline", "sharing_off"].includes(frame.code)) throw new UserComputerError(frame.code, frame);
        return frame.type === "ping";
      }
      return false;
    },
  };
}

// Node has ReadableStream.from, but the DOM typings this package compiles against do not.
function streamOf(source: AsyncGenerator<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await source.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await source.return(undefined);
    },
  });
}
