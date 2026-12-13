// Adapted from shadcn/ui registry/base-nova/ui/toast.tsx (MIT, © shadcn): a stack of Base UI toasts.
// Here the stack hangs from the top, so it never covers the message box at the bottom of a chat.
import type { ComponentProps } from "react";
import { Toast as ToastPrimitive } from "@base-ui/react/toast";
import { IconAlertOctagon, IconCircleCheck, IconLoader2, IconX } from "@tabler/icons-react";
import { cn } from "../../lib/utils";
import { Button } from "./button";

/** What a toast may set on its close button, such as a name that says what it closes. */
export interface ToastData {
  closeProps?: Pick<ComponentProps<"button">, "aria-label" | "onClick">;
}

export const useToastManager = ToastPrimitive.useToastManager<ToastData>;

const icons = { success: IconCircleCheck, error: IconAlertOctagon, loading: IconLoader2 };

function ToastIcon({ type }: { type: string | undefined }) {
  const Icon = icons[type as keyof typeof icons] as typeof IconX | undefined;
  if (!Icon) return null;
  return <Icon aria-hidden="true" data-slot="toast-icon"
    className={cn("size-4 shrink-0", type === "error" && "text-destructive", type === "loading" && "animate-spin")} />;
}

function ToastItem({ toast }: { toast: ToastPrimitive.Root.ToastObject<ToastData> }) {
  return (
    <ToastPrimitive.Root
      data-slot="toast"
      toast={toast}
      swipeDirection={["up", "right"]}
      className={cn(
        "group/toast pointer-events-auto absolute top-0 right-0 z-[calc(1000-var(--toast-index))] w-full origin-top rounded-2xl border bg-popover text-popover-foreground shadow-lg will-change-transform outline-none select-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
        "[--gap:0.75rem] [--height:var(--toast-frontmost-height,var(--toast-height))] [--offset-y:calc(var(--toast-offset-y)+calc(var(--toast-index)*var(--gap))+var(--toast-swipe-movement-y))] [--peek:0.75rem] [--scale:calc(max(0,1-(var(--toast-index)*0.1)))] [--shrink:calc(1-var(--scale))]",
        "h-(--height) [transform:translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)+(var(--toast-index)*var(--peek))+(var(--shrink)*var(--height))))_scale(var(--scale))] [transition:transform_500ms_cubic-bezier(0.22,1,0.36,1),opacity_500ms,height_150ms] motion-reduce:[transition:none]",
        // Keeps the pointer inside the stack while it crosses the gap between two open toasts.
        "after:absolute after:bottom-full after:left-0 after:h-[calc(var(--gap)+1px)] after:w-full after:content-['']",
        "data-expanded:h-(--toast-height) data-expanded:[transform:translateX(var(--toast-swipe-movement-x))_translateY(var(--offset-y))]",
        "data-limited:opacity-0 data-starting-style:opacity-0 data-starting-style:[transform:translateY(-50%)]",
        "data-ending-style:opacity-0 [&[data-ending-style]:not([data-limited]):not([data-swipe-direction])]:[transform:translateY(-50%)]",
        "data-ending-style:data-[swipe-direction=right]:[transform:translateX(calc(var(--toast-swipe-movement-x)+150%))_translateY(var(--offset-y))]",
        "data-ending-style:data-[swipe-direction=up]:[transform:translateY(calc(var(--toast-swipe-movement-y)-150%))]",
      )}
    >
      <ToastPrimitive.Content data-slot="toast-content"
        className="flex h-full items-center gap-3 overflow-hidden p-4 transition-opacity duration-250 data-behind:opacity-0 data-expanded:opacity-100">
        <ToastIcon type={toast.type} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <ToastPrimitive.Title data-slot="toast-title" className="text-sm font-medium" />
          <ToastPrimitive.Description data-slot="toast-description" className="text-sm text-muted-foreground tabular-nums wrap-anywhere" />
        </div>
        <ToastPrimitive.Action data-slot="toast-action" render={<Button variant="outline" size="sm" />} className="shrink-0" />
        {toast.type !== "loading" && (
          <ToastPrimitive.Close data-slot="toast-close" aria-label="Close notification" {...toast.data?.closeProps}
            render={<Button variant="ghost" size="icon-sm" />} className="shrink-0 text-muted-foreground hover:text-foreground">
            <IconX aria-hidden="true" />
          </ToastPrimitive.Close>
        )}
      </ToastPrimitive.Content>
    </ToastPrimitive.Root>
  );
}

function ToastList() {
  return useToastManager().toasts.map((toast) => <ToastItem key={toast.id} toast={toast} />);
}

/** Gives its children `useToastManager` and shows their toasts below the page header. */
export function Toaster({ children, ...props }: ToastPrimitive.Provider.Props) {
  return (
    <ToastPrimitive.Provider {...props}>
      {children}
      <ToastPrimitive.Portal>
        <ToastPrimitive.Viewport data-slot="toast-viewport"
          className="pointer-events-none fixed inset-x-4 top-24 z-50 mx-auto w-auto max-w-sm outline-none sm:right-4 sm:left-auto sm:mx-0 sm:w-full">
          <ToastList />
        </ToastPrimitive.Viewport>
      </ToastPrimitive.Portal>
    </ToastPrimitive.Provider>
  );
}
