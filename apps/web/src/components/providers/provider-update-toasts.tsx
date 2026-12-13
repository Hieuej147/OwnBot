import { useCallback, useEffect, useMemo, useState } from "react";
import { PROVIDER_NAMES, type ProviderSetting } from "@ownbot/contracts";
import { useProviderCommand } from "../../lib/providers/queries";
import { dismissProviderUpdate, isProviderUpdateDismissed } from "../../lib/providers/update-dismissals";
import { useToastManager } from "../ui/toast";

/** An offer leaves by itself; Settings > Providers keeps it. Only its close button hides it for good. */
const OFFER_MS = 10_000;

/** Mirrors one provider's update into a toast. */
function ProviderUpdateToast({ setting, viewerId }: { setting: ProviderSetting; viewerId: string }) {
  const { id, status, version, updateVersion } = setting;
  const name = PROVIDER_NAMES[id];
  const toastId = `provider-update:${id}`;
  const { add, update, close } = useToastManager();
  const { mutate, isPending, isError, isSuccess, data, variables, reset } = useProviderCommand(id);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const savedDismissal = useMemo(() => updateVersion && isProviderUpdateDismissed(viewerId, id, updateVersion), [viewerId, id, updateVersion]);
  const attemptedVersion = variables?.action === "update" ? variables.version : undefined;
  const completedVersion = isSuccess && attemptedVersion === data.version ? attemptedVersion : undefined;
  const availableVersion = updateVersion && !savedDismissal && !hidden.has(updateVersion) ? updateVersion : undefined;
  const offeredVersion = isPending ? attemptedVersion : availableVersion;
  const failed = Boolean(!isPending && offeredVersion && offeredVersion === attemptedVersion && (isError || (isSuccess && !completedVersion)));
  const canUpdate = status !== "connecting";

  const hide = useCallback((hiddenVersion: string) => {
    setHidden((previous) => new Set([...previous, hiddenVersion]));
  }, []);

  useEffect(() => {
    if (isPending && offeredVersion) {
      // `add` with a known id updates that toast, so every field of the state before is set again.
      add({ id: toastId, type: "loading", title: `Updating ${name} to v${offeredVersion}…`, description: undefined,
        actionProps: undefined, data: {}, onClose: undefined });
    } else if (offeredVersion) {
      add({
        id: toastId, type: failed ? "error" : "offer", timeout: failed ? 0 : OFFER_MS,
        title: failed ? `Could not update ${name}.` : `${name} update available`,
        description: version ? `v${version} → v${offeredVersion}` : `v${offeredVersion}`,
        actionProps: canUpdate
          ? { children: failed ? "Retry update" : "Update", onClick: () => mutate({ action: "update", version: offeredVersion }) }
          : undefined,
        data: { closeProps: { "aria-label": `Dismiss ${name} update`, onClick: () => dismissProviderUpdate(viewerId, id, offeredVersion) } },
        onClose: () => { hide(offeredVersion); if (failed) reset(); },
      });
    } else if (completedVersion) {
      add({ id: toastId, type: "success", timeout: 5000, title: `${name} updated to v${completedVersion}.`, description: undefined,
        actionProps: undefined, data: {}, onClose: reset });
    } else {
      close(toastId);
    }
  }, [add, close, toastId, name, id, viewerId, version, offeredVersion, completedVersion, isPending, failed, canUpdate, mutate, reset, hide]);

  // Leaving the chat takes the toast away without counting as a dismissal.
  useEffect(() => () => {
    update(toastId, { onClose: undefined });
    close(toastId);
  }, [update, close, toastId]);

  return null;
}

/** Offers provider updates as toasts. Needs a `Toaster` above it. */
export function ProviderUpdateToasts({ providers, viewerId }: { providers: readonly ProviderSetting[]; viewerId: string }) {
  return providers.filter(({ version, updateVersion }) => version || updateVersion).map((setting) => (
    <ProviderUpdateToast key={`${viewerId}:${setting.id}`} setting={setting} viewerId={viewerId} />
  ));
}
