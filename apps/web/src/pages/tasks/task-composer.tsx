import { useState } from "react";
import { IconDots, IconSend } from "@tabler/icons-react";
import { CreateTaskInputSchema, TASK_TEXT_LIMIT, type CreateTaskInput } from "@ownbot/contracts";
import type { BotRecord } from "../../lib/bots/types";
import { Avatar } from "../../components/bots/bot-avatar";
import { Button } from "../../components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "../../components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../components/ui/dropdown-menu";

type ComposerBot = Pick<BotRecord, "id" | "name" | "color" | "avatar">;

export function TaskComposer({ open, onClose, bots, lastBot, onCreate }: {
  open: boolean;
  onClose: () => void;
  bots: readonly ComposerBot[];
  lastBot: string | null;
  onCreate: (input: CreateTaskInput) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [botId, setBotId] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const bot = bots.find(({ id }) => id === (botId ?? lastBot)) ?? bots[0];
  const disabled = !bot || !text.trim() || pending;

  async function submit(start: boolean) {
    const input = CreateTaskInputSchema.safeParse({ text, botId: bot?.id, start });
    if (!input.success || pending) return;
    setPending(true);
    setError(false);
    try {
      await onCreate(input.data);
      setText("");
      setBotId(undefined);
      onClose();
    } catch {
      setError(true);
    } finally {
      setPending(false);
    }
  }

  return <Dialog open={open} onOpenChange={(next) => { if (!next && !pending) onClose(); }}>
    <DialogContent className="task-overlay">
      <DialogTitle>New task</DialogTitle>
      <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); void submit(true); }}>
        <textarea aria-label="What should the bot do?" placeholder="What should the bot do?" autoFocus required maxLength={TASK_TEXT_LIMIT}
          className="field-sizing-content min-h-24 max-h-[40vh] w-full resize-none rounded-xl border border-input bg-background p-3 text-base"
          value={text} onChange={(event) => setText(event.target.value)} onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit(true);
            }
          }} />
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="outline" className="w-fit" aria-label={"Bot: " + (bot?.name ?? "Choose a bot")} />}>
            {bot && <Avatar bot={bot} size="sm" className="size-6" />}{bot?.name ?? "Choose a bot"}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {bots.map((candidate) => <DropdownMenuItem key={candidate.id} onClick={() => setBotId(candidate.id)}>
              <Avatar bot={candidate} size="sm" className="size-7" />{candidate.name}
            </DropdownMenuItem>)}
          </DropdownMenuContent>
        </DropdownMenu>
        {!bot && <p className="text-muted-foreground">Add a bot before creating a task.</p>}
        {error && <p role="alert" className="text-destructive">Could not create the task. Try again.</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="Send options" disabled={disabled} />}><IconDots /></DropdownMenuTrigger>
            <DropdownMenuContent><DropdownMenuItem onClick={() => void submit(false)}>Save for later</DropdownMenuItem></DropdownMenuContent>
          </DropdownMenu>
          <Button type="submit" disabled={disabled}><IconSend />Send</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}
