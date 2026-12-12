import type { ComponentProps } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import FirstBotSetup from "./first-bot-setup";

interface NewBotDialogProps {
  open: boolean;
  member?: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: ComponentProps<typeof FirstBotSetup>["onCreate"];
  onInstallTemplate: ComponentProps<typeof FirstBotSetup>["onInstallTemplate"];
  onConnectProvider: () => void;
}

/** The bot setup form in a modal, opened from the sidebar's New bot button. */
export default function NewBotDialog({ open, member, onOpenChange, onCreate, onInstallTemplate, onConnectProvider }: NewBotDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogTitle>New bot</DialogTitle>
        <DialogDescription>{member ? "Your bot will be visible to you and host administrators." : "Create a bot from scratch or use a template."}</DialogDescription>
        <FirstBotSetup mode="additional" member={member} onCreate={onCreate} onInstallTemplate={onInstallTemplate} onCancel={() => onOpenChange(false)} onConnectProvider={onConnectProvider} />
      </DialogContent>
    </Dialog>
  );
}
