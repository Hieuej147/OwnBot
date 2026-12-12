import { useState } from "react";
import { CONFIRM_TEXT_ACTION, CONFIRM_TEXT_MAX_LENGTH, type AnswerQuestionBody, type ConfirmBlock } from "@ownbot/contracts";
import { Button } from "../ui/button";
import { promptCardClass } from "./question-card";

type Action = ConfirmBlock["actions"][number];
const variant = { primary: "default", secondary: "outline", danger: "destructive" } as const;

export function ConfirmCard({ block, busy, onAnswer }: {
  block: ConfirmBlock;
  busy: boolean;
  onAnswer: (body: AnswerQuestionBody) => void;
}) {
  const [selected, setSelected] = useState<ReadonlyMap<string, string>>(new Map());
  const [confirming, setConfirming] = useState<Action>();
  const [text, setText] = useState("");

  const respond = (action: Action) => {
    if (busy) return;
    const values = Object.fromEntries(block.fields?.flatMap((field) =>
      "select" in field ? [[field.select, selected.get(field.select) ?? field.options[0]!]] : []) ?? []);
    onAnswer({ actionId: action.id, values });
  };

  return (
    <section aria-label={block.title} className={promptCardClass}>
      <h3 className="break-words text-base leading-snug font-semibold">{block.title}</h3>
      {!!block.fields?.length && <dl className="grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 break-words">
        {block.fields.map((field, index) => <div className="contents" key={index}>
          <dt className="text-muted-foreground">{field.label}</dt>
          <dd>{"select" in field ? <select aria-label={field.label} disabled={busy || confirming !== undefined}
            className="max-w-full rounded-md border bg-background px-2 py-1" value={selected.get(field.select) ?? field.options[0]}
            onChange={(event) => {
              const { value } = event.currentTarget;
              setSelected((current) => new Map(current).set(field.select, value));
            }}>
            {field.options.map((option) => <option key={option} value={option}>{option}</option>)}
          </select> : <span className="whitespace-pre-wrap">{field.value}</span>}</dd>
        </div>)}
      </dl>}
      {block.preview && <div aria-label="Preview" tabIndex={0} className="max-h-48 overflow-auto rounded-lg border bg-muted/40 p-3 whitespace-pre-wrap break-words">
        {block.preview}
      </div>}
      {confirming ? (
        <fieldset className="rounded-lg border p-2" disabled={busy}>
          <legend className="px-1 font-medium">Confirm {confirming.label}?</legend>
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setConfirming(undefined)}>Cancel</Button>
            <Button size="sm" variant={variant[confirming.style ?? "secondary"]} onClick={() => respond(confirming)}>Confirm</Button>
          </div>
        </fieldset>
      ) : (
        <>
          <form className="flex items-center gap-2" onSubmit={(event) => {
            event.preventDefault();
            if (!busy && text.trim()) onAnswer({ actionId: CONFIRM_TEXT_ACTION, text: text.trim() });
          }}>
            <input aria-label="Write a reply" maxLength={CONFIRM_TEXT_MAX_LENGTH} placeholder="Write a reply"
              value={text} disabled={busy} onChange={(event) => setText(event.currentTarget.value)}
              className="h-8 min-w-0 flex-1 rounded-md border bg-background px-2" />
            <Button type="submit" size="sm" variant="outline" disabled={busy || !text.trim()}>Send reply</Button>
          </form>
          <div className="flex flex-wrap justify-end gap-2">
            <Button className="mr-auto" size="sm" variant="ghost" disabled={busy} onClick={() => onAnswer({ skipped: true })}>Skip</Button>
            {[...block.actions].reverse().map((action) => (
              <Button key={action.id} size="sm" variant={variant[action.style ?? "secondary"]} disabled={busy}
                className="h-auto min-h-7 max-w-full whitespace-normal break-words"
                onClick={() => action.confirm || action.style === "danger" ? setConfirming(action) : respond(action)}>{action.label}</Button>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
