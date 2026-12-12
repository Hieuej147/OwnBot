// Styles ported from OpenBot app/src/components/ui/sheet.tsx (MIT, © CopilotKit), a shadcn/ui Base UI sheet.
import { useRef } from "react";
import { Dialog as SheetPrimitive } from "@base-ui/react/dialog";
import { cn } from "../../lib/utils";

export function Sheet(props: SheetPrimitive.Root.Props) {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />;
}

interface SheetContentProps extends Omit<SheetPrimitive.Popup.Props, "title"> {
  /** The edge the sheet slides in from. */
  side?: "left" | "right";
  /** The sheet's accessible name (read by screen readers, not drawn). */
  title: string;
}

/**
 * A panel that slides in from the left or right edge over a dimmed backdrop (the mobile drawer
 * and sheet). It draws no chrome: the content brings its own close button;
 * Escape and a tap on the backdrop close it too.
 */
export function SheetContent({ side = "left", title, className, children, ...props }: SheetContentProps) {
  const popup = useRef<HTMLDivElement>(null);
  return (
    <SheetPrimitive.Portal>
      <SheetPrimitive.Backdrop
        data-slot="sheet-overlay"
        className="fixed inset-0 z-50 bg-black/10 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0 supports-backdrop-filter:backdrop-blur-xs"
      />
      <SheetPrimitive.Popup
        ref={popup}
        data-slot="sheet-content"
        data-side={side}
        // Focus the sheet itself, not its first button: that button is an IconButton whose
        // tooltip opens on focus.
        initialFocus={popup}
        className={cn(
          "fixed inset-y-0 z-50 flex h-full w-3/4 flex-col bg-popover bg-clip-padding text-sm text-popover-foreground shadow-lg transition duration-200 ease-in-out outline-none data-ending-style:opacity-0 data-starting-style:opacity-0 sm:max-w-sm data-[side=left]:left-0 data-[side=left]:border-r data-[side=left]:data-ending-style:translate-x-[-2.5rem] data-[side=left]:data-starting-style:translate-x-[-2.5rem] data-[side=right]:right-0 data-[side=right]:border-l data-[side=right]:data-ending-style:translate-x-[2.5rem] data-[side=right]:data-starting-style:translate-x-[2.5rem]",
          className,
        )}
        {...props}
      >
        <SheetPrimitive.Title className="sr-only">{title}</SheetPrimitive.Title>
        {children}
      </SheetPrimitive.Popup>
    </SheetPrimitive.Portal>
  );
}
