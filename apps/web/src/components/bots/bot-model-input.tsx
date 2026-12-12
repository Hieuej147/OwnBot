import type { ProviderModels } from "@ownbot/contracts";
import { Input } from "../ui/input";
import { Select } from "../ui/select";

export default function BotModelInput({ id, value, models, loading = false, disabled = false, showNote, onChange }: {
  id: string;
  value: string;
  models?: ProviderModels["models"];
  loading?: boolean;
  disabled?: boolean;
  showNote: boolean;
  onChange(value: string): void;
}) {
  if (models?.length) return <Select id={id} value={value} disabled={disabled}
    onChange={(event) => onChange(event.currentTarget.value)}>
    <option value="">Provider default</option>
    {value && !models.some(({ id }) => id === value) && <option value={value}>{value} (configured model)</option>}
    {models.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
  </Select>;

  return <>
    <Input id={id} value={value} onChange={(event) => onChange(event.currentTarget.value)}
      placeholder="Leave empty to use the provider default" disabled={loading || disabled}
      aria-describedby={showNote ? `${id}-note` : undefined} />
    {showNote && <p id={`${id}-note`} className="text-xs text-muted-foreground">
      {loading ? "Loading provider models…" : "Model list unavailable. Enter a model ID or leave it blank."}
    </p>}
  </>;
}
