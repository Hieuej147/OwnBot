import type { ExecutionIntent, UserComputerFrame, UserComputerRequest, UserComputerRun } from "@ownbot/contracts";

export interface UserComputerGateway {
  connected(scope: UserComputerRun, computerId: string, signal: AbortSignal): Promise<boolean>;
  request(scope: UserComputerRun, computerId: string, request: UserComputerRequest, signal: AbortSignal): AsyncIterable<UserComputerFrame>;
}

export class UserComputerError extends Error {
  constructor(readonly code: "denied" | "offline" | "timeout" | "unavailable") {
    super({
      denied: "This run cannot use your computer.",
      offline: "Your computer is offline. Check OwnBot Desktop and try again.",
      timeout: "Your computer did not answer.",
      unavailable: "The computer connection service is unavailable.",
    }[code]);
    this.name = "UserComputerError";
  }
}

/** Give a run only the computer capability it is eligible to use. */
export function userComputerForRun(
  gateway: UserComputerGateway, scope: UserComputerRun, intent: ExecutionIntent,
) {
  function check() {
    if (intent.bot.id !== scope.botId || intent.bot.runtimeKind === "agui_remote" ||
      intent.initiator !== "person" || intent.backgroundWork || intent.continuesRoutine) {
      throw new UserComputerError("denied");
    }
  }
  return {
    async connected(computerId: string, signal: AbortSignal) {
      check();
      return gateway.connected(scope, computerId, signal);
    },
    async * request(computerId: string, request: UserComputerRequest, signal: AbortSignal) {
      check();
      for await (const frame of gateway.request(scope, computerId, request, signal)) {
        if (frame.type === "error") throw new UserComputerError(frame.code);
        yield frame;
      }
    },
  };
}
