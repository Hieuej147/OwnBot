import type { ComponentType } from "react";
import { Link } from "react-router-dom";
import { IconArrowLeft, IconX } from "@tabler/icons-react";
import { cn } from "../../lib/utils";
import { IconButton } from "../ui/icon-button";

interface SectionGroup {
  label?: string;
  items: readonly { href: string; title: string; icon: ComponentType<{ className?: string }>; active: boolean }[];
}

/**
 * The sidebar of the settings and admin pages, after OpenBot's SettingsSidebar and AdminSidebar
 * (app/src/components/settings/settings-sidebar.tsx, components/admin/admin-sidebar.tsx, MIT, ©
 * CopilotKit): Back to app, then the pages, grouped where there are groups.
 */
export default function SectionSidebar({ label, backHref, groups, onNavigate, onClose }: {
  label: string;
  backHref: string;
  groups: readonly SectionGroup[];
  onNavigate: () => void;
  /** Given in the mobile drawer, which needs its own close button. */
  onClose?: (() => void) | undefined;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-1 px-2">
        <Link to={backHref} onClick={onNavigate} className="flex flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-foreground/5"><IconArrowLeft className="size-4" />Back to app</Link>
        {onClose ? <IconButton label="Close navigation" icon={<IconX />} onClick={onClose} /> : null}
      </header>
      <nav aria-label={label} className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-2">
        {groups.map((group, index) => (
          <div key={group.label ?? index} className="flex flex-col gap-px">
            {group.label ? <p className="px-2 pb-1 text-xs font-medium text-muted-foreground">{group.label}</p> : null}
            {group.items.map((item) => (
              <Link key={item.href} to={item.href} onClick={onNavigate} aria-current={item.active ? "page" : undefined} className={cn("flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-foreground/5", item.active && "bg-foreground/5 font-medium")}>
                <item.icon className="size-4 shrink-0" />{item.title}
              </Link>
            ))}
          </div>
        ))}
      </nav>
    </div>
  );
}
