import type { ComponentProps } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import FirstBotSetup from "./first-bot-setup";

interface NewBotDialogProps {
  open: boolean;
  member?: boolean;
  privateWorkspace?: boolean | undefined;
  onOpenChange: (open: boolean) => void;
  onCreate: ComponentProps<typeof FirstBotSetup>["onCreate"];
  onInstallTemplate: ComponentProps<typeof FirstBotSetup>["onInstallTemplate"];
  onConnectProvider: () => void;
}

/** The bot setup form in a modal, opened from the sidebar's New bot button. */
export default function NewBotDialog({ open, member, privateWorkspace, onOpenChange, onCreate, onInstallTemplate, onConnectProvider }: NewBotDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogTitle>New bot</DialogTitle>
        <DialogDescription>{member ? "Create a bot for your workspace." : "Create a bot from scratch or use a template."}</DialogDescription>
        <FirstBotSetup mode="additional" member={member} privateWorkspace={privateWorkspace} onCreate={onCreate} onInstallTemplate={onInstallTemplate} onCancel={() => onOpenChange(false)} onConnectProvider={onConnectProvider} />
      </DialogContent>
    </Dialog>
  );
}
