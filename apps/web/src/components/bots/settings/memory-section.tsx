import { type FormEvent, useEffect, useState } from "react";
import {
  BOT_MEMORY_LIMIT_DEFAULT,
  BOT_MEMORY_LIMIT_MAX,
  BOT_MEMORY_LIMIT_MIN,
  BOT_MEMORY_MAX_CHARACTERS,
  DEFAULT_MEMORY_REVIEW_INTERVAL,
  MEMORY_REVIEW_INTERVALS,
  type BotMemory,
  type BotMemoryInclusion,
  type BotMemoryList,
  type MemoryReviewInterval,
} from "@ownbot/contracts";
import type { Bot, BotPatch } from "../../../lib/bots/types";
import {
  createBotMemory,
  deleteBotMemory,
  listBotMemories,
  memoryErrorText,
  memoryOriginText,
  sortMemories,
  updateBotMemory,
  withMemory,
} from "../../../lib/bots/memories";
import { Button } from "../../ui/button";
import { fieldClassName, Input } from "../../ui/input";
import { Textarea } from "../../ui/textarea";

/**
 * The bot's memory persists across chats. Essential memories go with
 * every turn within the budget; searchable ones the bot finds when it needs them. What the person
 * writes or changes here the bot cannot change or forget.
 */
export default function MemorySection({ bot, onSave }: { bot: Bot; onSave: (patch: BotPatch) => Promise<void> }) {
  const [list, setList] = useState<BotMemoryList>();
  const [loadError, setLoadError] = useState(false);
  const [editing, setEditing] = useState<BotMemory | "new">();
  const [deleting, setDeleting] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const memoryLimit = bot.memoryLimit ?? BOT_MEMORY_LIMIT_DEFAULT;

  async function reload() {
    try {
      setList(await listBotMemories(bot.id));
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }

  useEffect(() => {
    let active = true;
    void listBotMemories(bot.id).then((value) => { if (active) setList(value); })
      .catch(() => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, [bot.id]);

  async function change(run: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await run();
    } catch (cause) {
      setError(memoryErrorText(cause, list?.limit ?? memoryLimit));
    } finally {
      setBusy(false);
    }
  }

  // Essential bytes come from the server; a change refetches so the budget stays right.
  const saved = (memory: BotMemory) => {
    setList((current) => current && { ...current, memories: withMemory(current.memories, memory) });
    setEditing(undefined);
    void reload();
  };

  if (loadError && !list) return <p role="alert" className="text-sm">Could not load this bot&apos;s memories. <Button variant="link" onClick={() => void reload()}>Try again</Button></p>;
  if (!list) return <p role="status" className="text-sm">Loading memories…</p>;

  const memories = sortMemories(list.memories);
  const usedPercent = Math.min(100, Math.round((list.essentialBytes / list.essentialBudgetBytes) * 100));
  const locked = busy;

  return <section aria-label="Memory" className="grid min-w-0 gap-4 break-words">
    <p className="text-sm text-muted-foreground">
      Facts this bot keeps across its chats. Essential ones go with every message; searchable ones the bot looks up when it needs them.
      The bot can&apos;t change or forget what you add or edit here.
    </p>
    <div className="grid gap-1">
      <label className="grid gap-1 text-sm">Memory review
        <select className={fieldClassName} value={bot.memoryReviewInterval ?? DEFAULT_MEMORY_REVIEW_INTERVAL} disabled={locked}
          onChange={(event) => {
            const memoryReviewInterval = Number(event.currentTarget.value) as MemoryReviewInterval;
            void change(() => onSave({ memoryReviewInterval }));
          }}>
          {MEMORY_REVIEW_INTERVALS.map((interval) => <option key={interval} value={interval}>
            {interval === 0 ? "Off" : `Every ${interval} turns`}
          </option>)}
        </select>
      </label>
      <p className="text-xs text-muted-foreground">{bot.runtime.kind === "cli"
        ? "When enabled, the bot can also review after a pause or when you clear context."
        : "The host must enable memory or skill sharing for this endpoint."}</p>
    </div>
    <div className="grid gap-1 text-sm">
      <p>{list.memories.length} of {list.limit} memories</p>
      <div role="meter" aria-label="Essential memory space" aria-valuemin={0} aria-valuemax={list.essentialBudgetBytes} aria-valuenow={list.essentialBytes}
        className="h-2 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-primary" style={{ width: `${usedPercent}%` }} />
      </div>
      <p className="text-xs text-muted-foreground">Essential memories use {usedPercent}% of their space.</p>
    </div>
    {error && <p role="alert" className="text-sm">{error}</p>}
    {editing === "new"
      ? <MemoryForm busy={busy} onCancel={() => setEditing(undefined)}
          onSubmit={(input) => change(async () => saved(await createBotMemory(bot.id, input)))} />
      : <div><Button variant="outline" disabled={locked || editing !== undefined || deleting !== undefined} onClick={() => setEditing("new")}>Add memory</Button></div>}
    {memories.length === 0
      ? <p className="text-sm text-muted-foreground">No memories yet. The bot saves facts as you chat, or you can add one.</p>
      : <ul aria-label="Memories" className="grid gap-2">{memories.map((memory) => <li key={memory.id} className="grid gap-2 rounded-lg border border-border p-3 text-sm">
          {editing !== "new" && editing?.id === memory.id
            ? <MemoryForm memory={memory} busy={busy} onCancel={() => setEditing(undefined)}
                onSubmit={(input) => change(async () => saved(await updateBotMemory(bot.id, memory.id, input)))} />
            : <>
                <p className="whitespace-pre-wrap">{memory.text}</p>
                <p className="text-xs text-muted-foreground">
                  {memory.inclusion === "essential" ? "Essential" : "Searchable"}
                  {memory.site ? ` · ${memory.site}` : ""} · {memoryOriginText(memory)}
                </p>
                {deleting === memory.id ? <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="destructive" disabled={busy} onClick={() => void change(async () => {
                    await deleteBotMemory(bot.id, memory.id);
                    setDeleting(undefined);
                    await reload();
                  })}>Confirm delete</Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDeleting(undefined)}>Cancel</Button>
                </div> : <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" disabled={locked || editing !== undefined || deleting !== undefined} onClick={() => setEditing(memory)}>Edit</Button>
                  <Button size="sm" variant="ghost" disabled={locked || editing !== undefined || deleting !== undefined}
                    onClick={() => void change(async () => saved(await updateBotMemory(bot.id, memory.id, { inclusion: memory.inclusion === "essential" ? "searchable" : "essential" })))}>
                    {memory.inclusion === "essential" ? "Make searchable" : "Make essential"}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={locked || editing !== undefined || deleting !== undefined} onClick={() => setDeleting(memory.id)}>Delete</Button>
                </div>}
              </>}
        </li>)}</ul>}
    <MemoryLimit key={list.limit} current={list.limit} disabled={locked} onSave={onSave} onSaved={() => void reload()} />
  </section>;
}

function MemoryForm({ memory, busy, onSubmit, onCancel }: {
  memory?: BotMemory; busy: boolean; onSubmit(input: { text: string; inclusion: BotMemoryInclusion; site: string | null }): Promise<void>; onCancel(): void;
}) {
  const [text, setText] = useState(memory?.text ?? "");
  const [inclusion, setInclusion] = useState<BotMemoryInclusion>(memory?.inclusion ?? "essential");
  const [site, setSite] = useState(memory?.site ?? "");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void onSubmit({ text, inclusion, site: site.trim() ? site.trim() : null });
  }

  return <form onSubmit={submit} aria-label={memory ? "Edit memory" : "New memory"} className="grid gap-3 rounded-lg border border-border p-3">
    <label className="grid gap-1 text-sm">Fact<Textarea value={text} required maxLength={BOT_MEMORY_MAX_CHARACTERS} disabled={busy}
      onChange={(event) => setText(event.currentTarget.value)} /></label>
    <div className="grid gap-2 sm:grid-cols-2">
      <label className="grid gap-1 text-sm">Kept as<select className={fieldClassName} value={inclusion} disabled={busy}
        onChange={(event) => setInclusion(event.currentTarget.value as BotMemoryInclusion)}>
        <option value="essential">Essential (every message)</option>
        <option value="searchable">Searchable (when needed)</option>
      </select></label>
      <label className="grid gap-1 text-sm">Website (optional)<Input value={site} placeholder="example.com" maxLength={2048} disabled={busy}
        onChange={(event) => setSite(event.currentTarget.value)} /></label>
    </div>
    <p className="text-xs text-muted-foreground">A searchable memory with a website comes up when the bot opens that site.</p>
    <div className="flex flex-wrap gap-2">
      <Button type="submit" disabled={busy || !text.trim()}>Save memory</Button>
      <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
    </div>
  </form>;
}

function MemoryLimit({ current, disabled, onSave, onSaved }: { current: number; disabled: boolean; onSave: (patch: BotPatch) => Promise<void>; onSaved(): void }) {
  const [value, setValue] = useState(String(current));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const limit = Number(value);
  const valid = Number.isInteger(limit) && limit >= BOT_MEMORY_LIMIT_MIN && limit <= BOT_MEMORY_LIMIT_MAX;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid) return;
    setBusy(true);
    setError(undefined);
    try {
      await onSave({ memoryLimit: limit });
      onSaved();
    } catch {
      setError("Could not change the limit.");
    } finally {
      setBusy(false);
    }
  }

  return <form onSubmit={(event) => void submit(event)} aria-label="Memory limit" className="grid gap-2 border-t border-border pt-4 text-sm">
    <label className="grid gap-1">Most memories this bot keeps
      <Input type="number" min={BOT_MEMORY_LIMIT_MIN} max={BOT_MEMORY_LIMIT_MAX} value={value} disabled={disabled || busy}
        onChange={(event) => setValue(event.currentTarget.value)} />
    </label>
    <p className="text-xs text-muted-foreground">Between {BOT_MEMORY_LIMIT_MIN} and {BOT_MEMORY_LIMIT_MAX}. Lowering it doesn&apos;t delete memories; the bot just can&apos;t add more until it is under the limit.</p>
    {error && <p role="alert">{error}</p>}
    <div><Button type="submit" variant="outline" disabled={disabled || busy || !valid || limit === current}>Save limit</Button></div>
  </form>;
}
