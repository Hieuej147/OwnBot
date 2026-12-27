import { useState, type ComponentProps } from "react";
import { IconArrowsShuffle } from "@tabler/icons-react";
import type { InstallBotTemplate } from "@ownbot/contracts";
import { appearanceFromSeed, randomAvatarSeed } from "../../lib/avatar/avatar";
import { Button } from "../ui/button";
import { Avatar } from "./bot-avatar";
import BotEditor, { type BotDraft } from "./bot-editor";
import BotTemplateGallery from "./bot-template-gallery";

/** What the form submits plus the chosen look and the welcome turn: the body of POST /api/bots. */
type NewBot = Parameters<Extract<ComponentProps<typeof BotEditor>, { bot: null }>["onSave"]>[0] & ReturnType<typeof appearanceFromSeed> & { welcome: true };

interface FirstBotSetupProps {
  /** "first": the page shown while the user has no bot; "additional": the New bot form. */
  mode: "first" | "additional";
  member?: boolean;
  privateWorkspace?: boolean | undefined;
  onCreate: (input: NewBot) => Promise<void>;
  onInstallTemplate: (input: InstallBotTemplate) => Promise<void>;
  onCancel?: () => void;
  onConnectProvider?: () => void;
}

const BLANK: BotDraft = { name: "", description: "", instructions: "" };

export default function FirstBotSetup({ mode, member, privateWorkspace, onCreate, onInstallTemplate, onCancel, onConnectProvider }: FirstBotSetupProps) {
  const [gallery, setGallery] = useState(false);
  const [appearance, setAppearance] = useState(() => appearanceFromSeed(randomAvatarSeed()));

  return (
    <div className="grid gap-5">
      {mode === "first" ? (
        <h1 className="text-xl font-semibold">Create your first bot</h1>
      ) : null}
      {!member && (gallery ? <BotTemplateGallery onInstall={onInstallTemplate} onBack={() => setGallery(false)} /> : (
        <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => setGallery(true)}>Start from a template</Button>
      ))}
      <div hidden={gallery}>
        <div className="grid gap-5">
          <div className="flex items-center gap-3">
            <Avatar bot={{ id: appearance.avatar.seed ?? "new-bot", ...appearance }} size="tile" aria-label="Avatar preview" />
            <Button type="button" variant="outline" size="sm" onClick={() => setAppearance(appearanceFromSeed(randomAvatarSeed()))}>
              <IconArrowsShuffle />New look
            </Button>
          </div>
          <BotEditor bot={null} draft={BLANK} member={member} privateWorkspace={privateWorkspace} onSave={(input) => onCreate({ ...input, ...appearance, welcome: true })}
            onCancel={onCancel} onConnectProvider={member ? undefined : onConnectProvider} />
        </div>
      </div>
    </div>
  );
}
