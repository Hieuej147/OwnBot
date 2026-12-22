import type { ExecutionIntent, UserComputerDownloadFrame, UserComputerErrorCode, UserComputerFrame, UserComputerWorkerRequest, UserComputerRun } from "@ownbot/contracts";

export interface UserComputerGateway {
  connected(scope: UserComputerRun, computerId: string, signal: AbortSignal): Promise<boolean>;
  request(scope: UserComputerRun, computerId: string, request: UserComputerWorkerRequest, signal: AbortSignal, input?: AsyncIterable<UserComputerDownloadFrame>): AsyncIterable<UserComputerFrame>;
}

export class UserComputerError extends Error {
  constructor(readonly code: UserComputerErrorCode | "unavailable") {
    super({
      denied: "This run cannot use your computer. Check the bot’s computer grant.",
      offline: "Your computer is offline. Open OwnBot Desktop and check that sharing is on.",
      update_desktop: "Update OwnBot Desktop on your computer to use this tool.",
      sharing_off: "Computer sharing is off. Enable it in OwnBot Desktop.",
      not_found: "That path was not found on your computer.",
      permission_denied: "Your computer denied access to that path.",
      is_directory: "That path is a directory.",
      not_a_file: "That path is not a regular file.",
      exists: "The destination already exists.",
      disk_full: "Your computer has insufficient disk space.",
      io_error: "Your computer could not complete the file operation.",
      binary_file: "That file range is not UTF-8 text. Use base64 or a file transfer.",
      invalid_data: "The file data is invalid or exceeds the chunk limit. Use a file transfer for larger writes.",
      checksum_mismatch: "The file transfer failed its size or checksum check.",
      timeout: "Your computer did not answer.",
      unavailable: "The computer connection service is unavailable.",
    }[code]);
    this.name = "UserComputerError";
  }
}

/** Give a run only the computer capability it is eligible to use. */
export function userComputerForRun(
  gateway: UserComputerGateway, scope: UserComputerRun, intent: ExecutionIntent, directGroupTurn = false,
) {
  function check() {
    if (intent.bot.id !== scope.botId || intent.bot.runtimeKind === "agui_remote" ||
      intent.initiator !== "person" || (intent.backgroundWork && !directGroupTurn) || intent.continuesRoutine) {
      throw new UserComputerError("denied");
    }
  }
  return {
    async connected(computerId: string, signal: AbortSignal) {
      check();
      return gateway.connected(scope, computerId, signal);
    },
    async * request(computerId: string, request: UserComputerWorkerRequest, signal: AbortSignal, input?: AsyncIterable<UserComputerDownloadFrame>) {
      check();
      for await (const frame of gateway.request(scope, computerId, request, signal, input)) {
        if (frame.type === "error") throw new UserComputerError(frame.code);
        yield frame;
      }
    },
  };
}
