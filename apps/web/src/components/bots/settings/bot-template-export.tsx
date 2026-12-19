import { useState } from "react";
import { botTemplateErrorMessage, exportBotTemplate } from "../../../lib/bots/templates";
import { saveFile } from "../../../lib/save-file";
import { Button } from "../../ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";

export default function BotTemplateExport({ botId, remote }: { botId: string; remote?: boolean }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();

  async function download() {
    setError(undefined);
    setPending(true);
    try {
      const template = await exportBotTemplate(botId);
      saveFile(new Blob([JSON.stringify(template)], { type: "application/json" }), "ownbot-template.json");
    } catch (error) {
      setError(botTemplateErrorMessage(error, "Could not export this bot as a template."));
    } finally {
      setPending(false);
    }
  }

  return (
    <Popover onOpenChange={(open) => { if (open) setError(undefined); }}>
      <PopoverTrigger render={<Button type="button" variant="outline" size="sm" className="self-start" />}>Export as template</PopoverTrigger>
      <PopoverContent className="grid max-w-[calc(100vw-2rem)] gap-3 p-4 text-sm">
        <h3 className="font-semibold">Export bot template</h3>
        <p><strong>Included</strong> · Profile{remote ? "" : ", instructions, suggested CLI runtime"}, enabled skill revisions with text files, and bot time schedules.</p>
        <p><strong>Excluded</strong> · Memories, chats, workspace files, credentials, integrations, external agent URLs, group routines, and past one-time schedules.</p>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <Button type="button" size="sm" disabled={pending} onClick={() => void download()}>Download JSON</Button>
      </PopoverContent>
    </Popover>
  );
}
