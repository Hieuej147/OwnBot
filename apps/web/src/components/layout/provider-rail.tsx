import { PROVIDER_NAMES, type ProviderSetting } from "@ownbot/contracts";
import { Link } from "react-router-dom";
import { providerSettingsPath } from "../../app/routes";
import { isConnected, managedProviders } from "../../lib/providers/catalog";
import { orderedUsageWindows, planLimit, usageName } from "../../lib/providers/usage";
import { PlanLimitBars, PlanLimitRing } from "../providers/plan-limit-bars";
import { ProviderMark } from "../providers/provider-mark";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

export function ProviderRail({ providers, onNavigate }: { providers: readonly ProviderSetting[]; onNavigate: () => void }) {
  const accounts = managedProviders(providers).flatMap((provider) => isConnected(provider) && provider.usage?.length
    ? [{ id: provider.id, windows: orderedUsageWindows(provider.usage) }]
    : []);
  if (accounts.length === 0) return null;
  return (
    <nav aria-label="Provider usage" className="flex shrink-0 flex-col gap-1.5 overflow-y-auto px-2 py-1">
      {accounts.map(({ id, windows }) => {
        const name = PROVIDER_NAMES[id];
        const label = [name, ...windows.map((window) => `${usageName(window)} ${planLimit(window.usedPercent).remaining}% left`)].join(", ");
        return (
          <Tooltip key={id}>
            <TooltipTrigger render={<Link
              to={providerSettingsPath(id)}
              onClick={onNavigate}
              aria-label={label}
              className="relative grid size-9 shrink-0 place-items-center rounded-full text-xs font-semibold hover:bg-foreground/5 focus-visible:outline-2 focus-visible:outline-ring"
            />}>
              {[...windows].reverse().map((window, index) => <PlanLimitRing key={window.kind} window={window} inner={index > 0} />)}
              <ProviderMark id={id} />
            </TooltipTrigger>
            <TooltipContent role="tooltip" side="right" sideOffset={8} className="w-56 flex-col items-start gap-3 rounded-lg border bg-popover py-3 text-popover-foreground shadow-md">
              <span className="font-semibold">{name} plan limits</span>
              <PlanLimitBars windows={windows} />
            </TooltipContent>
          </Tooltip>
        );
      })}
    </nav>
  );
}
