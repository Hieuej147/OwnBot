import { IconMoon, IconSettings, IconShieldLock, IconSun, IconUser } from "@tabler/icons-react";
import { useTheme } from "../../lib/theme/use-theme";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";

interface UserMenuProps {
  /** Who is signed in (name or email); undefined while loading. */
  label: string | undefined;
  isAdmin: boolean;
  onSettings: () => void;
  onAdmin: () => void;
}

/**
 * The account entry at the foot of the sidebar, after OpenBot's user menu
 * (app/src/components/app-sidebar/app-sidebar.tsx, MIT, © CopilotKit): Admin (administrators only;
 * the server guards it either way), Settings (usage, activity and notifications live there) and the theme.
 */
export default function UserMenu({ label, isAdmin, onSettings, onAdmin }: UserMenuProps) {
  const { theme, toggleTheme } = useTheme();
  const dark = theme === "dark";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" className="h-10 w-full justify-start gap-2 px-2 hover:bg-foreground/5" aria-label="Account menu" />}>
        <span className="grid size-7 place-items-center rounded-full bg-muted"><IconUser className="size-4" /></span>
        <span className="min-w-0 truncate text-sm">{label ?? "Account"}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" sideOffset={8} className="min-w-56 p-1.5">
        {isAdmin
          ? <DropdownMenuItem onClick={onAdmin}><IconShieldLock />Host administration</DropdownMenuItem>
          : <DropdownMenuItem onClick={onSettings}><IconSettings />Settings</DropdownMenuItem>}
        <DropdownMenuItem onClick={toggleTheme}>{dark ? <IconSun /> : <IconMoon />}{dark ? "Light theme" : "Dark theme"}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
