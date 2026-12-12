import { useId, type ReactNode } from "react";
import { cn } from "../../lib/utils";

export interface AvatarOption<T extends string> {
  value: T;
  label: string;
  /** Drawn inside the option; the label stays as its accessible name. */
  icon?: ReactNode;
}

interface AvatarOptionGroupProps<T extends string> {
  legend: string;
  options: readonly AvatarOption<T>[];
  value: T;
  onChange: (value: T) => void;
}

/** A radio group of icon or text options. Native radios, so the arrow keys move and select. */
export default function AvatarOptionGroup<T extends string>({ legend, options, value, onChange }: AvatarOptionGroupProps<T>) {
  const name = useId();
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">{legend}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map((option) => (
          <label key={option.value} className="relative">
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={option.value === value}
              onChange={() => onChange(option.value)}
              aria-label={option.label}
              className="peer sr-only"
            />
            <span
              className={cn(
                "flex cursor-pointer items-center justify-center rounded-xl border border-border text-muted-foreground transition-colors hover:bg-accent",
                "peer-checked:border-foreground peer-checked:bg-accent peer-checked:text-foreground peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring",
                option.icon ? "size-12" : "h-9 px-3 text-sm",
              )}
            >
              {option.icon ?? option.label}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
