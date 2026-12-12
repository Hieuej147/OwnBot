import { reloadPage } from "../../app/routes";
import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAccountTimezone, useSetAccountTimezone } from "../../lib/routines/account-timezone";
import { fieldClassName } from "../ui/input";
import { getAuthConfig, getMe, signOut } from "../../lib/auth/queries";
import { queryKeys } from "@ownbot/client-core";
import { Badge, Initial, SettingsGroup, SettingsRow } from "../ui/settings-rows";
import { Button } from "../ui/button";
import { isHostManager, OffboardingCleanupPendingSchema } from "@ownbot/contracts";
import { ApiError, leaveHost } from "../../lib/auth/membership";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import SkillLearningSetting from "./skill-learning-setting";

/**
 * General (rakazo GeneralSettingsPanels' account card): who is signed in, and signing out. The
 * single-user mode has nobody to sign out and says so.
 */
export default function GeneralSection({ reload = reloadPage }: { reload?: () => void }) {
  const me = useQuery({ queryKey: queryKeys.me, queryFn: getMe, retry: false, staleTime: Infinity });
  const config = useQuery({ queryKey: queryKeys.authConfig, queryFn: getAuthConfig, retry: false });
  const [leaving, setLeaving] = useState(false);
  const [confirmExit, setConfirmExit] = useState(false);
  const [exitingHost, setExitingHost] = useState(false);
  const [exitFailed, setExitFailed] = useState(false);
  if (!me.data || !config.data) return <p className="text-sm text-muted-foreground" role="status">Loading…</p>;
  const user = me.data;
  const label = user.name ?? user.email;
  async function exitHost() {
    setExitingHost(true);
    setExitFailed(false);
    try {
      await leaveHost();
      reload();
    } catch (error) {
      if (error instanceof ApiError && OffboardingCleanupPendingSchema.safeParse(error.body).success) reload();
      else setExitFailed(true);
    } finally {
      setExitingHost(false);
    }
  }
  return (
    <div className="space-y-8">
      <SettingsGroup title="Account" label="Account">
        <SettingsRow
          label={
            <div className="flex min-w-0 items-center gap-3">
              <Initial text={label} />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <p className="truncate">{label}</p>
                  {user.role === "admin" ? <Badge>Admin</Badge> : user.role === "owner" ? <Badge>Owner</Badge> : null}
                </div>
                {user.name ? <p className="truncate text-xs text-muted-foreground">{user.email}</p> : null}
              </div>
            </div>
          }
        />
      </SettingsGroup>
      {config.data.mode === "providers" && user.role !== "owner" && (
        <SettingsGroup title="Host membership" label="Host membership">
          <SettingsRow label="Leave this host" control={<Button type="button" variant="outline" size="sm" onClick={() => {
            setExitFailed(false);
            setConfirmExit(true);
          }}>Leave host</Button>} />
          <Dialog open={confirmExit} onOpenChange={(open) => { if (!exitingHost) setConfirmExit(open); }}>
            <DialogContent>
              <DialogTitle>Leave this host?</DialogTitle>
              <DialogDescription>Your sessions and device keys will be revoked, your routines will stop, and the host will retain your data.</DialogDescription>
              {exitFailed && <p role="alert">Could not leave the host. Try again.</p>}
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" disabled={exitingHost} onClick={() => setConfirmExit(false)}>Cancel</Button>
                <Button type="button" variant="destructive" disabled={exitingHost} onClick={() => { void exitHost(); }}>Leave host</Button>
              </div>
            </DialogContent>
          </Dialog>
        </SettingsGroup>
      )}
      <AccountTimezone />
      {isHostManager(user.role) && <SkillLearningSetting />}
      <SettingsGroup title="Sign-in" label="Sign-in">
        {config.data.mode === "single_user" ? (
          <SettingsRow label={<span className="text-muted-foreground">Single-user mode: this deployment has no sign-in.</span>} />
        ) : (
          <SettingsRow
            label="Sign out of OwnBot on this browser"
            control={<Button type="button" variant="outline" size="sm" disabled={leaving} onClick={() => { setLeaving(true); void signOut().finally(reload); }}>Sign out</Button>}
          />
        )}
      </SettingsGroup>
    </div>
  );
}

/** The account's time zone (rakazo): a routine without its own runs in it. */
function AccountTimezone() {
  const id = useId();
  const zone = useAccountTimezone();
  const save = useSetAccountTimezone();
  const zones = ["UTC", ...Intl.supportedValuesOf("timeZone")];
  return (
    <SettingsGroup title="Time zone" label="Time zone">
      <SettingsRow
        label={<label htmlFor={id}>Routines run in this time zone unless one chooses its own.</label>}
        control={zone.data ? (
          <select id={id} className={fieldClassName} value={zone.data} disabled={save.isPending} onChange={(event) => save.mutate(event.target.value)}>
            {[...new Set([zone.data, ...zones])].map((name) => <option key={name}>{name}</option>)}
          </select>
        ) : <span className="text-xs text-muted-foreground">{zone.isError ? "Could not load" : "Loading…"}</span>}
      />
      {save.isError ? <p role="alert" className="text-sm font-medium">Could not save the time zone.</p> : null}
    </SettingsGroup>
  );
}
