import type { ExecutionIntent, UserComputerDownloadFrame, UserComputerErrorCode, UserComputerFrame, UserComputerWorkerRequest, UserComputerRun } from "@ownbot/contracts";

export interface UserComputerGateway {
  connected(scope: UserComputerRun, computerId: string, signal: AbortSignal): Promise<boolean>;
  request(scope: UserComputerRun, computerId: string, request: UserComputerWorkerRequest, signal: AbortSignal, input?: AsyncIterable<UserComputerDownloadFrame>): AsyncIterable<UserComputerFrame>;
}

export class UserComputerError extends Error {
  constructor(readonly code: UserComputerErrorCode | "unavailable", detail?: { matches?: number; lines?: number[]; reason?: "exact_text" }, request?: UserComputerWorkerRequest) {
    super({
      denied: "This run cannot use your computer. Check the bot’s computer grant.",
      offline: "Your computer is offline. Open OwnBot Desktop and check that sharing is on.",
      update_desktop: "Update OwnBot Desktop on your computer to use this tool.",
      sharing_off: "Computer sharing is off. Enable it in OwnBot Desktop.",
      ambiguous: `The exact text has ${detail?.matches ?? "multiple"} matches on your computer${detail?.lines?.length ? ` (first lines: ${detail.lines.join(", ")})` : ""}. Specify a unique string or use replaceAll.`,
      no_change: "The operation would not change the file.",
      changed_on_disk: "The file changed on your computer. Read it again before editing.",
      not_empty: "The directory is not empty. Pass recursive to delete its contents.",
      not_found: detail?.reason === "exact_text" ? "The exact text was not found in the file on your computer."
        : request?.type === "command.output" || request?.type === "command.stop"
          ? "That background command was not found for this bot on your computer."
          : "That path or patch context was not found on your computer.",
      permission_denied: "Your computer denied access to that path.",
      is_directory: "That path is a directory.",
      not_a_file: "That path is not a regular file.",
      exists: "The destination already exists.",
      disk_full: "Your computer has insufficient disk space.",
      io_error: "Your computer could not complete the file operation.",
      binary_file: "That file range is not UTF-8 text. Use base64 or a file transfer.",
      invalid_data: request?.type === "screen.input"
        ? "Screen input is invalid. Take a screenshot first and use coordinates inside that image."
        : request?.type === "screen.capture" ? "Your computer returned an invalid screenshot."
          : "The file data is invalid or exceeds the chunk limit. Use a file transfer for larger writes.",
      checksum_mismatch: "The file transfer failed its size or checksum check.",
      user_took_over: "Screen control ended because the person used their computer.",
      portal_denied: "The desktop portal declined screen access.",
      portal_unavailable:
        "Screen access requires a supported Wayland session. Choose a monitor when OwnBot asks.",
      windows_unsupported: "Window tools are unsupported on this desktop. They require KDE Plasma Wayland.",
      window_not_found: "That window is no longer open. List windows again and choose a current window id.",
      windows_failed: "Your computer could not complete the KWin window operation.",
      ui_tree_off: "The person must turn on Let bots read app controls in the OwnBot Desktop tray.",
      ui_unavailable: "Your computer could not read the controls for that window. Open it again after enabling app controls and try again.",
      ui_stale: "That app-control snapshot is stale. Read the tree again with my_computer_ui_tree.",
      ui_action_failed: "Your computer could not act on that control. Read the tree or take a screenshot to check the current state.",
      password_entry: "The person needs to type this password themselves.",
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
        if (frame.type === "error") throw new UserComputerError(frame.code, frame, request);
        yield frame;
      }
    },
  };
}
