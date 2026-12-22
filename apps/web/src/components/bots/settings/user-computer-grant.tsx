import { useMe } from "../../../lib/auth/queries";
import { useUserComputerGrant } from "../../../lib/auth/user-computers";
import { Switch } from "../../ui/switch";

export default function UserComputerGrant({ botId }: { botId: string }) {
  const user = useMe().data;
  const { grant, update } = useUserComputerGrant(user?.id, botId);
  if (!grant.data || grant.isError) return null;

  return <section className="rounded-xl border border-border p-3">
    <div className="flex items-center justify-between gap-3">
      <p className="text-sm font-medium">Can use my computer</p>
      <Switch label="Can use my computer" checked={grant.data.enabled} disabled={update.isPending}
        onChange={(enabled) => update.mutate(enabled)} />
    </div>
    {update.isError && <p role="alert" className="mt-2 text-sm">Could not save computer access. Try again.</p>}
  </section>;
}
