import { useMe } from "../../../lib/auth/queries";
import { useUserComputerGrant } from "../../../lib/auth/user-computers";
import { Switch } from "../../ui/switch";

export default function UserComputerGrant({ botId }: { botId: string }) {
  const user = useMe().data;
  const { grant, update, updateCommands } = useUserComputerGrant(user?.id, botId);
  if (!grant.data || grant.isError) return null;

  const busy = update.isPending || updateCommands.isPending;
  const commandLabel = "Run commands and control the screen without asking";
  return <section className="rounded-xl border border-border p-3">
    <div className="flex items-center justify-between gap-3">
      <p className="text-sm font-medium">Can use my computer</p>
      <Switch label="Can use my computer" checked={grant.data.enabled} disabled={busy}
        onChange={(enabled) => update.mutate(enabled)} />
    </div>
    {grant.data.enabled && grant.data.runWithoutAsking !== undefined && (
      <div className="mt-3 border-t border-border pt-3">
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm font-medium">{commandLabel}</p>
          <Switch label={commandLabel} checked={grant.data.runWithoutAsking} disabled={busy}
            onChange={(enabled) => updateCommands.mutate(enabled)} />
        </div>
        <p className="mt-1 text-xs text-muted-foreground">This bot can run shell commands as your desktop account and start controlling your screen without an OwnBot approval dialog. Your desktop may still ask for screen permissions.</p>
      </div>
    )}
    {(update.isError || updateCommands.isError) && <p role="alert" className="mt-2 text-sm">Could not save computer access. Try again.</p>}
  </section>;
}
