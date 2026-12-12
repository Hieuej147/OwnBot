import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { IconChevronLeft, IconMenu2 } from "@tabler/icons-react";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { IconButton } from "../ui/icon-button";

const WIDTHS = { prose: "max-w-2xl", wide: "max-w-5xl" } as const;

/**
 * A page inside the app frame, after OpenBot's PageShell (app/src/components/layout/page-shell.tsx,
 * MIT, © CopilotKit): an optional bar (sidebar toggle, back link), then a centred column with the
 * title, an action and a description. The pane scrolls inside itself.
 */
export default function PageShell({ title, description, action, back, onOpenSidebar, width = "prose", className, children }: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  back?: { href: string; label: string };
  /** Given on mobile, where the sidebar is a drawer. */
  onOpenSidebar?: (() => void) | undefined;
  width?: keyof typeof WIDTHS;
  className?: string;
  children: ReactNode;
}) {
  const bar = back !== undefined || onOpenSidebar !== undefined;
  return (
    <>
      {bar ? (
        <div className="flex h-14 w-full shrink-0 items-center gap-1 px-3">
          {onOpenSidebar ? <IconButton label="Open sidebar" icon={<IconMenu2 />} onClick={onOpenSidebar} /> : null}
          {back ? <Button variant="ghost" render={<Link to={back.href} />}><IconChevronLeft />{back.label}</Button> : null}
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className={cn("mx-auto flex w-full flex-col gap-6 px-4 pb-12", bar ? "pt-6" : "pt-12", WIDTHS[width], className)}>
          <header className="flex flex-col gap-2">
            <div className="flex flex-row items-center justify-between gap-4">
              <h1 className="text-2xl font-bold">{title}</h1>
              {action}
            </div>
            {description ? <p className="max-w-prose text-sm leading-relaxed text-pretty text-muted-foreground">{description}</p> : null}
          </header>
          {children}
        </div>
      </div>
    </>
  );
}
