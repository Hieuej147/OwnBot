import type { ThreadHistoryResponse } from "@ownbot/contracts";

export function chatReady(foreground: AbortSignal | undefined, loaded: boolean, missing: boolean) {
  return !!foreground && !foreground.aborted && loaded && !missing;
}

/** Compare the import inputs, including edits to older rows and changes to tool cards. */
export function createHistoryImport() {
  let version: string | undefined;
  return (history: Pick<ThreadHistoryResponse, "headId" | "messages">, importHistory: () => void, dirty = false) => {
    const next = JSON.stringify([history.headId, history.messages]);
    if (next === version && !dirty) return false;
    importHistory();
    version = next;
    return true;
  };
}
