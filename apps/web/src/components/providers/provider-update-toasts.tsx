import { useEffect, useMemo, useState } from "react";
import { IconX } from "@tabler/icons-react";
import { PROVIDER_NAMES, type ProviderSetting } from "@ownbot/contracts";
import { useProviderCommand } from "../../lib/providers/queries";
import { dismissProviderUpdate, isProviderUpdateDismissed } from "../../lib/providers/update-dismissals";
import { Button } from "../ui/button";
import { ProviderMark } from "./provider-mark";

function ProviderUpdateToast({ setting, viewerId }: { setting: ProviderSetting; viewerId: string }) {
  const { id, status, version, updateVersion } = setting;
  const name = PROVIDER_NAMES[id];
  const { mutate, isPending, isError, isSuccess, data, variables, reset } = useProviderCommand(id);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const savedDismissal = useMemo(() => updateVersion && isProviderUpdateDismissed(viewerId, id, updateVersion), [viewerId, id, updateVersion]);
  const attemptedVersion = variables?.action === "update" ? variables.version : undefined;
  const completedVersion = isSuccess && attemptedVersion === data.version ? attemptedVersion : undefined;

  useEffect(() => {
    if (!completedVersion) return;
    const timer = window.setTimeout(reset, 5000);
    return () => window.clearTimeout(timer);
  }, [completedVersion, reset]);

  const availableVersion = updateVersion && !savedDismissal && !dismissed.has(updateVersion) ? updateVersion : undefined;
  const offeredVersion = isPending ? attemptedVersion : availableVersion;
  const failed = !isPending && offeredVersion && offeredVersion === attemptedVersion && (isError || (isSuccess && !completedVersion));
  if (!offeredVersion && !completedVersion) return null;

  function dismiss() {
    if (offeredVersion) {
      dismissProviderUpdate(viewerId, id, offeredVersion);
      setDismissed((previous) => new Set([...previous, offeredVersion]));
    }
    reset();
  }

  return (
    <div className="pointer-events-auto grid shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2 rounded-xl border bg-card p-3 text-sm text-card-foreground shadow-md">
      <span className="mt-0.5 grid size-7 place-items-center rounded-md bg-muted"><ProviderMark id={id} /></span>
      <div className="grid gap-1">
        <p role="status" className="font-medium">{isPending
          ? `Updating ${name} to v${attemptedVersion}…`
          : offeredVersion ? `${name} update available` : `${name} updated to v${completedVersion}.`}</p>
        {offeredVersion && <p className="text-xs text-muted-foreground tabular-nums wrap-anywhere">
          {version ? `v${version} → v${offeredVersion}` : `v${offeredVersion}`}
        </p>}
        {isPending && <progress aria-label={`Updating ${name}`} className="mt-1 h-1 w-full accent-primary" />}
        {failed && <p role="alert" className="text-xs text-destructive">Could not update {name}.</p>}
        {offeredVersion && (
          <Button size="sm" className="mt-1 justify-self-start" disabled={isPending || status === "connecting"}
            onClick={() => mutate({ action: "update", version: offeredVersion })}>
            {isPending ? "Updating…" : failed ? "Retry update" : "Update"}
          </Button>
        )}
      </div>
      <Button size="icon-xs" variant="ghost" aria-label={`Dismiss ${name} update`}
        disabled={isPending} onClick={dismiss}><IconX /></Button>
    </div>
  );
}

export function ProviderUpdateToasts({ providers, viewerId }: { providers: readonly ProviderSetting[]; viewerId: string }) {
  return (
    <section aria-label="Provider updates" className="pointer-events-none absolute top-0 right-0 z-[15] flex max-h-[min(50%,16rem)] w-full max-w-sm flex-col gap-2 overflow-y-auto px-3 py-2 empty:hidden">
      {providers.filter(({ version, updateVersion }) => version || updateVersion).map((setting) => (
        <ProviderUpdateToast key={`${viewerId}:${setting.id}`} setting={setting} viewerId={viewerId} />
      ))}
    </section>
  );
}
