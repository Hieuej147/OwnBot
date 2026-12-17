import { PROVIDER_NAMES, type ProviderId } from "@ownbot/contracts";
import { useProviderModels } from "../../lib/providers/queries";
import { Button } from "../ui/button";
import { Badge, SettingsGroup, SettingsRow } from "../ui/settings-rows";

export function ProviderModelList({ id, paused, refreshing, onRefresh }: {
  id: ProviderId; paused: boolean; refreshing: boolean; onRefresh: (() => void) | undefined;
}) {
  const models = useProviderModels(paused ? null : id);
  return (
    <SettingsGroup title="Models" action={onRefresh && (
      <Button size="sm" variant="outline" disabled={paused || refreshing || models.isFetching} onClick={onRefresh}>
        Refresh models
      </Button>
    )}>
      {paused || models.isPending ? <SettingsRow label={<span role="status">Loading models…</span>} /> : models.isError ? (
        <SettingsRow label={<span role="alert">Could not load models.</span>}
          control={<Button size="sm" variant="outline" disabled={refreshing || models.isFetching} onClick={() => void models.refetch()}>Try again</Button>} />
      ) : models.data.models.length === 0 ? <SettingsRow label="No models reported." /> : (
        <ul aria-label={`${PROVIDER_NAMES[id]} models`} className="max-h-64 divide-y overflow-y-auto">
          {models.data.models.map((model) => (
            <li key={model.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
              <span className="min-w-0 wrap-anywhere">
                <span className="block font-medium">{model.name}</span>
                {model.id !== model.name && <span className="block text-xs text-muted-foreground">{model.id}</span>}
              </span>
              {model.isDefault && <Badge>Provider default</Badge>}
            </li>
          ))}
        </ul>
      )}
    </SettingsGroup>
  );
}
