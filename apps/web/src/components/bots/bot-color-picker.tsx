import { useId } from "react";
import { BOT_COLORS, type BotColor } from "../../lib/bots/bot-colors";
import { cn } from "../../lib/utils";

interface BotColorPickerProps {
  /** The bot's current colour (#rrggbb). */
  value: string;
  onChange: (color: string) => void;
}

/**
 * A row of swatches for the avatar colour. Native radio buttons, so the arrow keys work. A bot
 * using older settings may have a colour outside the palette: it shows as an extra, selected swatch.
 */
export default function BotColorPicker({ value, onChange }: BotColorPickerProps) {
  const name = useId();
  const current = value.toLowerCase();
  const swatches: readonly BotColor[] = BOT_COLORS.some((color) => color.value === current)
    ? BOT_COLORS
    : [...BOT_COLORS, { name: "Current colour", value: current }];

  return (
    <fieldset className="grid gap-2">
      <legend className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">Colour</legend>
      <div className="flex flex-wrap gap-2">
        {swatches.map((color) => (
          <label key={color.value} className="relative">
            <input
              type="radio"
              name={name}
              value={color.value}
              checked={current === color.value}
              onChange={() => onChange(color.value)}
              aria-label={color.name}
              className="peer sr-only"
            />
            <span
              className={cn(
                "block size-7 cursor-pointer rounded-full ring-offset-2 ring-offset-background transition-shadow",
                "peer-checked:ring-2 peer-checked:ring-foreground peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring",
              )}
            >
              {/* The colour is data: an SVG fill attribute, like the avatar's, so no style attribute is needed. */}
              <svg viewBox="0 0 2 2" className="block size-full" aria-hidden="true">
                <circle cx={1} cy={1} r={1} fill={color.value} />
              </svg>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
