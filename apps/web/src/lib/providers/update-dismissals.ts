import type { ProviderId } from "@ownbot/contracts";

function storageKey(viewerId: string, provider: ProviderId, version: string) {
  return `ownbot:provider-update-dismissed:${JSON.stringify([viewerId, provider, version])}`;
}

export function isProviderUpdateDismissed(viewerId: string, provider: ProviderId, version: string) {
  try {
    return globalThis.localStorage.getItem(storageKey(viewerId, provider, version)) === "1";
  } catch {
    return false;
  }
}

export function dismissProviderUpdate(viewerId: string, provider: ProviderId, version: string) {
  try {
    globalThis.localStorage.setItem(storageKey(viewerId, provider, version), "1");
  } catch {
    // The notice can still be dismissed in the current page.
  }
}
