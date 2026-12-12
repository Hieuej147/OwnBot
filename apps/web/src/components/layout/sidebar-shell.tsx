import type { ReactNode } from "react";
import { Sheet, SheetContent } from "../ui/sheet";

interface SidebarShellProps {
  sidebar: ReactNode;
  /** The sidebar's width on md and up: 340px for chats, 300px for settings and admin (as in OpenBot). */
  width?: "chats" | "pages";
  isMobile: boolean;
  drawerOpen: boolean;
  onDrawerOpenChange: (open: boolean) => void;
  children: ReactNode;
}

/**
 * The app frame, after OpenBot's SidebarShell (app/src/components/layout/sidebar-shell.tsx, MIT, ©
 * CopilotKit): a 340px sidebar beside one viewport-high main pane that scrolls inside itself. Below
 * md the sidebar is a drawer.
 */
export default function SidebarShell({ sidebar, width = "chats", isMobile, drawerOpen, onDrawerOpenChange, children }: SidebarShellProps) {
  return (
    <div className="flex h-dvh overflow-hidden bg-background text-foreground">
      {isMobile ? (
        <Sheet open={drawerOpen} onOpenChange={onDrawerOpenChange}>
          <SheetContent side="left" title={width === "chats" ? "Chats" : "Navigation"} className="w-[85%] max-w-[340px] bg-sidebar text-sidebar-foreground">
            {sidebar}
          </SheetContent>
        </Sheet>
      ) : (
        <aside aria-label={width === "chats" ? "Chats" : "Navigation"} className={`flex ${width === "chats" ? "w-[340px]" : "w-[300px]"} shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground`}>
          {sidebar}
        </aside>
      )}
      <main className="flex min-w-0 flex-1 flex-col">{children}</main>
    </div>
  );
}
