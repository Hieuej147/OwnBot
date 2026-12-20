import { useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { SkillProcedureSchema, taughtTaskPrompt, type SkillProcedure, type TeachDraftCard } from "@ownbot/contracts";
import { chatPath } from "../../app/routes";
import { useBotList } from "../../lib/bots/queries";
import { discardTeaching, getTeaching, saveTeaching, teachingError, teachingKey, testTeaching } from "../../lib/panel/teaching";
import { skillQueries } from "../../lib/skills";
import { useBotChats } from "../../lib/threads/queries";
import RoutineForm from "../bots/routines/routine-form";
import { Button } from "../ui/button";
import { Input, fieldClassName } from "../ui/input";

const lines = (value: string) => value.split("\n").map((line) => line.trim()).filter(Boolean);
const list = (values: readonly string[]) => values.map((value, index) => <li key={index}>{value}</li>);

function TaughtRoutine({ botId, initial, onClose, onSaved }: {
  botId: string;
  initial: { name: string; prompt: string };
  onClose: () => void;
  onSaved: () => void;
}) {
  const threads = useBotChats(botId);
  const client = useQueryClient();
  return <RoutineForm botId={botId} initial={initial} threads={threads.data ?? []} onCancel={onClose} onSaved={async () => {
    await client.invalidateQueries({ queryKey: ["routines"] });
    onSaved();
  }} />;
}

export function DraftSkillCard({ card }: { card: TeachDraftCard }) {
  const { botId, sessionId, draft, truncated } = card;
  const id = useId();
  const client = useQueryClient();
  const canEdit = useBotList().data?.find(({ id }) => id === botId)?.runtime.kind === "cli";
  const queryKey = teachingKey(botId);
  const { data, isError, refetch } = useQuery({
    queryKey, queryFn: ({ signal }) => getTeaching(botId, signal), enabled: canEdit, retry: false,
  });
  const current = canEdit && data?.id === sessionId ? data : undefined;
  const active = current?.status === "draft";
  const saved = current?.status === "saved" ? current : undefined;
  const [fields, setFields] = useState<SkillProcedure>(() => SkillProcedureSchema.strip().parse(draft));
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState("");
  const [runThread, setRunThread] = useState("");
  const [routine, setRoutine] = useState<{ name: string; prompt: string }>();
  const [routineSaved, setRoutineSaved] = useState(false);

  async function cacheSession(session: Awaited<ReturnType<typeof getTeaching>>) {
    await client.cancelQueries({ queryKey });
    client.setQueryData(queryKey, session);
  }

  function perform(work: () => Promise<void>, fallback: string) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError("");
    void work().catch((failure: unknown) => {
      setError(teachingError(failure, fallback));
      void refetch();
    }).finally(() => { busy.current = false; setPending(false); });
  }

  function submit(action: (checked: SkillProcedure) => void) {
    const parsed = SkillProcedureSchema.safeParse(fields);
    if (!parsed.success) {
      setError("Use a lowercase, hyphenated name, complete the description and when to use, and enter 1–6 steps. Keep each entry short and omit secret values.");
      return;
    }
    setError("");
    setFields(parsed.data);
    action(parsed.data);
  }

  function edit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const value = (name: string) => String(form.get(name) ?? "");
    setFields({
      name: value("name").trim(), description: value("description"), whenToUse: value("whenToUse"),
      steps: lines(value("steps")), inputs: lines(value("inputs")), checks: lines(value("checks")), askFirst: lines(value("askFirst")),
    });
    setEditing(false);
  }

  function addRoutine() {
    setRoutineSaved(false);
    if (saved) {
      setRoutine({ name: saved.name, prompt: `Use the installed skill ${JSON.stringify(saved.name)} to perform its task. Follow the normal tool policy and approvals, and report the result.` });
    } else {
      submit((checked) => setRoutine({ name: checked.name, prompt: taughtTaskPrompt(checked) }));
    }
  }

  return <section aria-labelledby={`${id}-title`} className="my-3 grid w-full min-w-0 max-w-2xl gap-4 rounded-xl border border-border bg-card p-4 text-sm text-card-foreground wrap-anywhere sm:p-5">
    <header className="flex items-start justify-between gap-3">
      <div className="min-w-0 space-y-1">
        <p className="text-xs font-medium text-muted-foreground">{saved ? "Saved skill" : "Draft skill"}</p>
        <h3 id={`${id}-title`} className="text-base font-semibold">{saved?.name ?? fields.name.replaceAll("-", " ")}</h3>
        <p className="leading-relaxed text-muted-foreground">{fields.description}</p>
      </div>
      {active && !routine && !editing && <Button size="sm" variant="ghost" disabled={pending} onClick={() => setEditing(true)}>Edit</Button>}
    </header>
    {truncated && <p className="text-xs text-muted-foreground">The recording reached its size limit. Review any missing steps.</p>}
    {editing && active ? <form onSubmit={edit} className="grid gap-3">
      <label className="grid gap-1">Name<Input name="name" defaultValue={fields.name} maxLength={64} required /></label>
      <label className="grid gap-1">Description<Input name="description" defaultValue={fields.description} maxLength={320} required /></label>
      <label className="grid gap-1">When to use<Input name="whenToUse" defaultValue={fields.whenToUse} maxLength={320} required /></label>
      {([
        ["steps", "Steps", fields.steps], ["inputs", "Inputs it needs", fields.inputs ?? []],
        ["checks", "Checks", fields.checks], ["askFirst", "When to ask first", fields.askFirst],
      ] as const).map(([name, label, entries]) => <label key={name} className="grid gap-1">{label}
        <textarea className={fieldClassName} name={name} rows={3} maxLength={1800} defaultValue={entries.join("\n")} />
      </label>)}
      <div className="flex gap-2">
        <Button size="sm" type="submit">Done editing</Button>
        <Button size="sm" variant="ghost" type="button" onClick={() => setEditing(false)}>Cancel</Button>
      </div>
    </form> : <>
      <div>
        <h4 className="mb-1 font-medium">Steps</h4>
        <ol className="list-decimal space-y-1 pl-5 leading-relaxed">{list(fields.steps)}</ol>
      </div>
      <div>
        <h4 className="mb-1 font-medium">Inputs it needs</h4>
        {fields.inputs?.length ? <ul className="list-disc space-y-1 pl-5 leading-relaxed">{list(fields.inputs)}</ul> : <p className="text-muted-foreground">None listed</p>}
      </div>
      <details className="text-muted-foreground">
        <summary className="cursor-pointer font-medium">When to use, checks, and approvals</summary>
        <p className="mt-2">{fields.whenToUse}</p>
        {fields.checks.length > 0 && <div className="mt-2"><h4>Checks</h4><ul className="list-disc pl-5">{list(fields.checks)}</ul></div>}
        {fields.askFirst.length > 0 && <div className="mt-2"><h4>When to ask first</h4><ul className="list-disc pl-5">{list(fields.askFirst)}</ul></div>}
      </details>
      {(active || saved) && !routine && <div className="flex flex-wrap gap-2 border-t border-border pt-3">
        {active && <Button size="sm" disabled={pending} onClick={() => submit((checked) => perform(async () => {
          await cacheSession(await saveTeaching(botId, sessionId, checked));
          void client.invalidateQueries({ queryKey: skillQueries });
        }, "Could not save the skill."))}>Save</Button>}
        <Button size="sm" variant="outline" disabled={pending} onClick={() => {
          const run = (checked?: SkillProcedure) => perform(async () => {
            setRunThread((await testTeaching(botId, sessionId, checked)).threadId);
          }, "Could not start the test run.");
          if (saved) run();
          else submit(run);
        }}>Test</Button>
        <Button size="sm" variant="outline" disabled={pending} onClick={addRoutine}>Add to routine</Button>
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => perform(async () => {
          await discardTeaching(botId, sessionId);
          await cacheSession(null);
        }, "Could not close the teaching session.")}>{saved ? "Done" : "Discard"}</Button>
      </div>}
    </>}
    {canEdit && routine && <TaughtRoutine botId={botId} initial={routine} onClose={() => setRoutine(undefined)} onSaved={() => {
      setRoutine(undefined);
      setRoutineSaved(true);
    }} />}
    {routineSaved && <p role="status">Routine created.</p>}
    {canEdit && data !== undefined && !active && !saved && <p className="text-muted-foreground">This draft session has ended.</p>}
    {runThread && <p role="status">Test started. <Link className="underline" to={chatPath(runThread)}>Open test run</Link></p>}
    {canEdit && isError && <Button size="sm" variant="outline" className="justify-self-start" onClick={() => { void refetch(); }}>Reload draft actions</Button>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </section>;
}
