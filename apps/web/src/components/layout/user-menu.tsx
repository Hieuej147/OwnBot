import { useState } from "react";
import { useSignOut } from "../account/use-sign-out";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { IconLogout, IconMoon, IconSettings, IconShieldLock, IconSun, IconUser } from "@tabler/icons-react";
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
 * the server guards it either way), Settings (usage, activity and notifications live there), the theme and sign-out.
 */
export default function UserMenu({ label, isAdmin, onSettings, onAdmin }: UserMenuProps) {
  const { theme, toggleTheme } = useTheme();
  const { config, leaving, signOutAndReload } = useSignOut();
  const [confirming, setConfirming] = useState(false);
  const dark = theme === "dark";
  return (
    <>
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
          {config?.mode === "providers" && (
            <DropdownMenuItem onClick={() => setConfirming(true)}><IconLogout />Sign out</DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={confirming} onOpenChange={(open) => { if (!leaving) setConfirming(open); }}>
        <DialogContent className="max-w-sm">
          <DialogTitle>Sign out of OwnBot?</DialogTitle>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" disabled={leaving} onClick={() => setConfirming(false)}>Cancel</Button>
            <Button type="button" disabled={leaving} onClick={signOutAndReload}>Sign out</Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
