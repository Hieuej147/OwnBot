import { cn } from "../../lib/utils";

/** An on/off setting: a native checkbox shown as a switch, so it keeps keyboard and form behaviour. */
export function Switch({ checked, disabled, label, onChange, className }: {
  checked: boolean;
  disabled?: boolean;
  /** Read by assistive technology when no visible label names the switch. */
  label: string;
  onChange: (checked: boolean) => void;
  className?: string;
}) {
  return (
    <span className={cn("relative inline-flex h-5 w-9 shrink-0", className)}>
      <input
        type="checkbox"
        role="switch"
        aria-label={label}
        aria-checked={checked}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="peer absolute inset-0 z-10 m-0 size-full cursor-pointer appearance-none opacity-0 disabled:cursor-not-allowed"
      />
      <span aria-hidden="true" className="pointer-events-none absolute inset-0 rounded-full bg-input transition-colors peer-checked:bg-primary peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-disabled:opacity-50" />
      <span aria-hidden="true" className="pointer-events-none absolute top-0.5 left-0.5 size-4 rounded-full bg-background shadow transition-transform peer-checked:translate-x-4" />
    </span>
  );
}
