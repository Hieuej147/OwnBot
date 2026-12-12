import { IconAsterisk, IconBrandGithubCopilot, IconBrandOpenai, IconTerminal2 } from "@tabler/icons-react";
import { PROVIDER_NAMES, type ProviderId } from "@ownbot/contracts";

const icons: Partial<Record<ProviderId, typeof IconAsterisk>> = {
  claude: IconAsterisk,
  codex: IconBrandOpenai,
  copilot: IconBrandGithubCopilot,
  opencode: IconTerminal2,
};

export function ProviderMark({ id }: { id: ProviderId }) {
  const Icon = icons[id];
  return Icon
    ? <Icon aria-hidden="true" className="size-4.5 shrink-0" />
    : <span aria-hidden="true" className="text-xs font-semibold">{PROVIDER_NAMES[id].slice(0, 2)}</span>;
}
