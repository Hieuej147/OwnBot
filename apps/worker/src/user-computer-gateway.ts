import { randomUUID } from "node:crypto";
import {
  USER_COMPUTER_INTERNAL_PATH, USER_COMPUTER_MAX_MESSAGE_BYTES, UserComputerFrameSchema,
  UserComputerInternalRequestSchema, type UserComputerRequest, type UserComputerRun,
} from "@ownbot/contracts";
import {
  signUserComputerRequest, USER_COMPUTER_SIGNATURE_HEADER,
} from "../../../packages/contracts/src/user-computer.node.ts";
import { UserComputerError, type UserComputerGateway } from "@ownbot/runner/services/user-computer-gateway.ts";

export function createHttpUserComputerGateway(apiUrl: string, key: string, send = fetch): UserComputerGateway {
  const url = new URL(USER_COMPUTER_INTERNAL_PATH, apiUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("OWNBOT_COMPUTER_API_URL must be an HTTP or HTTPS address without credentials");
  }

  async function* request(
    scope: UserComputerRun, computerId: string, command: UserComputerRequest | undefined, signal: AbortSignal,
  ) {
    const body = JSON.stringify(UserComputerInternalRequestSchema.parse({ nonce: randomUUID(), scope, computerId, request: command }));
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    const response = await send(url, {
      method: "POST", body, signal: lifetime, redirect: "error",
      headers: {
        "content-type": "application/json",
        [USER_COMPUTER_SIGNATURE_HEADER]: signUserComputerRequest(key, USER_COMPUTER_INTERNAL_PATH, body),
      },
    }).catch(() => {
      lifetime.throwIfAborted();
      throw new UserComputerError("unavailable");
    });
    if (response.status === 404) {
      await response.body?.cancel();
      yield { type: "error", code: "offline" } as const;
      return;
    }
    if (!response.ok || !response.body || response.headers.get("content-type") !== "application/x-ndjson") {
      await response.body?.cancel();
      throw new UserComputerError("unavailable");
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const reader = response.body.getReader();
    let partial = "";
    let received = false;
    try {
      for (;;) {
        lifetime.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) {
          if (partial || !received) throw new UserComputerError("unavailable");
          return;
        }
        partial += decoder.decode(value, { stream: true });
        if (Buffer.byteLength(partial) > USER_COMPUTER_MAX_MESSAGE_BYTES) throw new UserComputerError("unavailable");
        let newline = partial.indexOf("\n");
        while (newline >= 0) {
          const frame = UserComputerFrameSchema.parse(JSON.parse(partial.slice(0, newline)));
          partial = partial.slice(newline + 1);
          received = true;
          yield frame;
          newline = partial.indexOf("\n");
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  return {
    request: (scope, computerId, command, signal) => request(scope, computerId, command, signal),
    async connected(scope, computerId, signal) {
      for await (const frame of request(scope, computerId, undefined, signal)) {
        if (frame.type === "error" && frame.code !== "offline") throw new UserComputerError(frame.code);
        return frame.type === "ping";
      }
      return false;
    },
  };
}
