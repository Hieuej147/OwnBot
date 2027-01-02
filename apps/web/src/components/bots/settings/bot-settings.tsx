import { useOwnerModelLabel } from "../../../lib/providers/queries";
import { useState, type ReactNode } from "react";
import {
  IconArrowLeft,
  IconBell,
  IconBook,
  IconBrain,
  IconChevronRight,
  IconBulb,
  IconClock,
  IconCpu,
  IconDeviceDesktop,
  IconMessage,
  IconPlug,
  IconShield,
  IconTerminal2,
  IconUser,
  IconX,
} from "@tabler/icons-react";
import { PROVIDER_NAMES } from "@ownbot/contracts";
import type { Bot, BotPatch } from "../../../lib/bots/types";
import type { AccountSection, BotSection } from "../../../app/routes";
import type { AppearancePatch } from "../../../lib/avatar/avatar";
import type { AvatarMotionId } from "../../../lib/avatar/avatar-motion";
import { DraftGuard, useLeaveGuard } from "../../account/draft-guard";
import { Button } from "../../ui/button";
import { IconButton } from "../../ui/icon-button";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";
import { SettingsGroup } from "../../ui/settings-rows";
import AvatarStudio from "../avatar-studio";
import { Avatar } from "../bot-avatar";
import BotEditor from "../bot-editor";
import ConnectorsSection from "../connectors/connectors-section";
import RoutinesSection from "../routines/routines-section";
import BotTemplateExport from "./bot-template-export";
import MemorySection from "./memory-section";
import MessagingSection from "./messaging-section";
import NotificationsSection from "./notifications-section";
import PermissionsSection from "./permissions-section";
import SandboxSection from "./sandbox-section";
import SkillsSection from "./skills-section";
import UserComputerGrant from "./user-computer-grant";
import WebsiteLogins from "./website-logins";

export type { BotSection } from "../../../app/routes";

interface SectionItem {
  id: BotSection;
  label: string;
  description: string;
  icon: ReactNode;
}

interface SectionGroup {
  title: string;
  items: readonly SectionItem[];
}

const SECTION_GROUPS: readonly SectionGroup[] = [
  {
    title: "Profile",
    items: [
      { id: "general", label: "General", description: "Name, description, and appearance", icon: <IconUser className="size-4" /> },
    ],
  },
  {
    title: "Brain",
    items: [
      { id: "instructions", label: "Instructions", description: "System prompt and behavior", icon: <IconBrain className="size-4" /> },
      { id: "runtime", label: "Model & runtime", description: "Provider, model, and reasoning", icon: <IconCpu className="size-4" /> },
    ],
  },
  {
    title: "Knows",
    items: [
      { id: "connections", label: "Connections", description: "MCP servers and app access", icon: <IconPlug className="size-4" /> },
      { id: "memory", label: "Memory", description: "What the bot remembers across chats", icon: <IconBulb className="size-4" /> },
      { id: "skills", label: "Skills", description: "Reusable instructions pinned to this bot", icon: <IconBook className="size-4" /> },
    ],
  },
  {
    title: "Does",
    items: [
      { id: "permissions", label: "Permissions", description: "Tool approval rules", icon: <IconShield className="size-4" /> },
      { id: "computer", label: "Your computer", description: "Files and commands on your connected desktop", icon: <IconDeviceDesktop className="size-4" /> },
      { id: "sandbox", label: "Sandbox", description: "Network access and website logins", icon: <IconTerminal2 className="size-4" /> },
      { id: "routines", label: "Routines", description: "Scheduled runs and webhooks", icon: <IconClock className="size-4" /> },
      { id: "messaging", label: "Messaging", description: "Slack and Microsoft Teams", icon: <IconMessage className="size-4" /> },
    ],
  },
  {
    title: "Notify me",
    items: [
      { id: "notifications", label: "Notifications", description: "Worker status and alerts", icon: <IconBell className="size-4" /> },
    ],
  },
];

const SECTION_LABELS = Object.fromEntries(
  SECTION_GROUPS.flatMap((group) => group.items.map((item) => [item.id, item.label])),
) as Record<BotSection, string>;

interface Props {
  bot: Bot;
  member?: boolean;
  motion: AvatarMotionId;
  section: BotSection | null;
  onSection: (section: BotSection | null) => void;
  onAccount: (section: AccountSection) => void;
  initialRoutine?: string | undefined;
  onSave: (patch: BotPatch) => Promise<void>;
  onAppearanceChange: (patch: AppearancePatch) => Promise<void>;
  onClose?: () => void;
  /** Also hold route changes while a draft is unsaved; needs a data router. */
  blockNavigation?: boolean;
  /** Wrap in a local DraftGuard when mounted outside a parent DraftGuard. */
  standaloneDraftGuard?: boolean;
}

/**
 * Grouped Agent settings inside the bot's right panel: root overview with grouped rows
 * (Profile, Brain, Knows, Does, Notify me), each opening its sub-page inside the panel with
 * draft protection on leaving a dirty sub-page.
 */
export default function BotSettings(props: Props) {
  if (props.standaloneDraftGuard === false) return <SettingsPanelBody {...props} />;
  return (
    <DraftGuard blockNavigation={props.blockNavigation ?? false}>
      <SettingsPanelBody {...props} />
    </DraftGuard>
  );
}

function SettingsPanelBody(props: Props) {
  const leave = useLeaveGuard();
  const { bot, motion, onSection, onClose, onAppearanceChange } = props;
  const member = props.member ?? false;
  const ownerModel = useOwnerModelLabel(bot.runtime.kind === "cli" ? bot.runtime.provider : null, bot.memberPrivate === true, member);
  const available = (id: BotSection) => (!member || id !== "messaging") &&
    (bot.runtime.kind !== "agui_remote" || (id !== "instructions" && id !== "sandbox" && id !== "computer"));
  const section = props.section && available(props.section) ? props.section : null;

  if (section === null) {
    const runtimeSummary =
      bot.runtime.kind === "agui_remote"
        ? "External AG-UI agent"
        : `${bot.runtime.provider ? PROVIDER_NAMES[bot.runtime.provider] : "Choose a provider"} · ${ownerModel.label === undefined ? bot.modelId ?? "Default model" : `Model chosen by the host owner: ${ownerModel.label}`}`;

    return (
      <div className="flex flex-col gap-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-3">
            <Avatar bot={bot} motion={motion} size="sm" />
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold">{bot.name}</h2>
              <p className="truncate text-xs text-muted-foreground">{runtimeSummary}</p>
            </div>
          </div>
          {onClose ? <IconButton label="Close" icon={<IconX />} onClick={() => leave(onClose)} /> : null}
        </div>
        {SECTION_GROUPS.map((group) => (
          <SettingsGroup key={group.title} title={group.title} label={group.title}>
            {group.items.filter((item) => available(item.id)).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => onSection(item.id)}
                className="flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none"
              >
                <span className="grid size-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground" aria-hidden>
                  {item.icon}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-foreground">{item.label}</span>
                  <span className="block truncate text-xs text-muted-foreground">{item.description}</span>
                </span>
                <IconChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              </button>
            ))}
          </SettingsGroup>
        ))}
      </div>
    );
  }

  return (
    <div className="flex min-h-full flex-col gap-4">
      <div className="flex items-center gap-2 border-b border-border pb-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="Back"
          onClick={() => leave(() => onSection(null))}
        >
          <IconArrowLeft className="size-4" aria-hidden />
          Back
        </Button>
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{SECTION_LABELS[section]}</h2>
        {onClose ? <IconButton label="Close" icon={<IconX />} onClick={() => leave(onClose)} /> : null}
      </div>
      <SettingsBody {...props} section={section} onAppearanceChange={onAppearanceChange} />
    </div>
  );
}

function SettingsBody({
  bot,
  member = false,
  motion,
  section,
  initialRoutine,
  onSave,
  onAppearanceChange,
  onAccount,
}: Omit<Props, "section"> & { section: BotSection }) {
  const leave = useLeaveGuard();
  const [revision, setRevision] = useState(0);
  return (
    <div className="flex min-h-full flex-col gap-4">
      {section === "general" && <AppearancePicker bot={bot} motion={motion} onChange={onAppearanceChange} />}
      {(section === "general" || section === "instructions" || section === "runtime") && (
        <BotEditor
          key={`${bot.id}:${section}:${revision}`}
          bot={bot}
          section={section}
          member={member}
          onSave={onSave}
          onCancel={() => setRevision((value) => value + 1)}
        />
      )}
      {section === "connections" && (
        <ConnectorsSection bot={bot} scope="bot" managedMcp={!member} onManage={() => leave(() => onAccount("connections"))} />
      )}
      {section === "memory" && <MemorySection key={bot.id} bot={bot} onSave={onSave} />}
      {section === "skills" && <SkillsSection key={bot.id} bot={bot} />}
      {section === "permissions" && <PermissionsSection key={bot.id} botId={bot.id} />}
      {section === "notifications" && <NotificationsSection key={bot.id} botId={bot.id} />}
      {section === "messaging" && <MessagingSection key={bot.id} bot={bot} />}
      {section === "computer" && <UserComputerGrant key={`computer:${bot.id}`} botId={bot.id} />}
      {section === "sandbox" && (
        <>
          <SandboxSection key={bot.id} botId={bot.id} restricted={bot.memberPrivate} />
          <WebsiteLogins key={`logins:${bot.id}`} botId={bot.id} />
        </>
      )}
      {section === "routines" && <RoutinesSection bot={bot} initialRoutine={initialRoutine} member={member} />}
      {section === "general" && !member && <BotTemplateExport key={bot.id} botId={bot.id} remote={bot.runtime.kind === "agui_remote"} />}
    </div>
  );
}

export function AppearancePicker({
  bot,
  motion,
  onChange,
}: {
  bot: Bot;
  motion: AvatarMotionId;
  onChange: (patch: AppearancePatch) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  return (
    <Popover open={open} onOpenChange={(next) => { if (next || !saving) setOpen(next); }}>
      <PopoverTrigger aria-label="Edit appearance" className="flex items-center gap-3 rounded-xl p-2 text-left hover:bg-accent">
        <Avatar bot={bot} motion={motion} />
        <span className="text-sm">Edit appearance</span>
      </PopoverTrigger>
      <PopoverContent className="max-h-[75dvh] overflow-y-auto p-4">
        <AvatarStudio
          key={bot.id}
          bot={bot}
          motion={motion}
          onChange={async (patch) => {
            setSaving(true);
            try {
              await onChange(patch);
            } finally {
              setSaving(false);
            }
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
