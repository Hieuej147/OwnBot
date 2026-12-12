import type { ComponentProps, ReactNode } from "react";
import { Button } from "./button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

interface IconButtonProps extends Omit<ComponentProps<typeof Button>, "aria-label" | "children" | "size"> {
  /** What the button does. Required: it is the accessible name and the tooltip text. */
  label: string;
  /** The icon to show (a Tabler icon element). */
  icon: ReactNode;
  /** Which side of the button the tooltip opens on. */
  tooltipSide?: ComponentProps<typeof TooltipContent>["side"];
}

/** A square button that shows only an icon, named by `label` for screen readers and in a tooltip. */
export function IconButton({ label, icon, tooltipSide, variant = "ghost", ...props }: IconButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button variant={variant} size="icon" aria-label={label} {...props} />}>{icon}</TooltipTrigger>
      <TooltipContent side={tooltipSide}>{label}</TooltipContent>
    </Tooltip>
  );
}
