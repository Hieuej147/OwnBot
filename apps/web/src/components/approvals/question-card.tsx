import { useEffect, useId, useRef, useState } from "react";
import { IconX } from "@tabler/icons-react";
import { QUESTION_ANSWER_MAX_LENGTH, type AnswerQuestionBody, type InterruptQuestions } from "@ownbot/contracts";
import { Button } from "../ui/button";

type Draft = { picked: string[]; text: string };
const emptyDraft: Draft = { picked: [], text: "" };
const optionKey = (index: number) => String.fromCharCode(65 + index);

export const promptCardClass = "flex max-h-[50dvh] min-w-0 flex-col gap-3 overflow-y-auto rounded-xl border border-border bg-card px-4 py-3 text-sm shadow-sm";

function answerOf(draft: Draft, multiSelect?: boolean): string | string[] {
  const text = draft.text.trim();
  if (!multiSelect || draft.picked.length === 0) return text || draft.picked[0] || "";
  return text && !draft.picked.includes(text) ? [...draft.picked, text] : draft.picked;
}

export function QuestionCard({ botName, questions, busy, onAnswer }: {
  botName: string;
  questions: InterruptQuestions;
  busy: boolean;
  onAnswer: (body: AnswerQuestionBody) => void;
}) {
  const [step, setStep] = useState(0);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map());
  const lastStep = questions.length - 1;
  const current = questions[step]!;
  const { id, header, question, detail, options, multiSelect, isSecret } = current;
  const draft = drafts.get(id) ?? emptyDraft;
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const customInput = useRef<HTMLInputElement>(null);
  const focusStep = useRef(false);
  useEffect(() => {
    if (focusStep.current) heading.current?.focus();
  }, [step]);

  const move = (page: number) => {
    focusStep.current = true;
    setStep(page);
  };
  const edit = (next: Draft) => setDrafts((previous) => new Map(previous).set(id, next));
  const next = (value: Draft, skip = false) => {
    if (busy || (!skip && answerOf(value, multiSelect).length === 0)) return;
    if (step < lastStep) {
      move(step + 1);
      return;
    }
    const answers = questions.map((entry) => ({
      questionId: entry.id, answer: answerOf(entry.id === id ? value : drafts.get(entry.id) ?? emptyDraft, entry.multiSelect) || null,
    }));
    onAnswer(answers.some(({ answer }) => answer !== null) ? { answers } : { skipped: true });
  };
  const pick = (label: string) => {
    if (multiSelect) {
      edit({ ...draft, picked: draft.picked.includes(label) ? draft.picked.filter((value) => value !== label) : [...draft.picked, label] });
      return;
    }
    const selected = { picked: [label], text: "" };
    edit(selected);
    next(selected);
  };

  return (
    <section aria-label={`Question from ${botName}`} className={promptCardClass} onKeyDown={(event) => {
      if (busy || event.target === customInput.current || event.altKey || event.ctrlKey || event.metaKey || event.repeat) return;
      if (!/^[A-Za-z]$/.test(event.key)) return;
      const index = event.key.toUpperCase().charCodeAt(0) - 65;
      const option = options?.[index];
      if (option) {
        event.preventDefault();
        pick(option.label);
      } else if (index === (options?.length ?? 0)) {
        event.preventDefault();
        customInput.current?.focus();
      }
    }}>
      {(header || lastStep > 0) && <div className="flex items-center justify-between gap-2">
        {header && <span className="w-fit rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground">{header}</span>}
        {lastStep > 0 && <span className="ml-auto text-xs tabular-nums text-muted-foreground" aria-label={`Question ${step + 1} of ${questions.length}`}>
          {step + 1} / {questions.length}
        </span>}
        {lastStep > 0 && <Button type="button" variant="ghost" size="icon-xs" aria-label="Skip all questions" disabled={busy}
          onClick={() => onAnswer({ skipped: true })}><IconX /></Button>}
      </div>}
      <h3 id={headingId} ref={heading} tabIndex={-1} className="break-words text-base leading-snug font-semibold outline-none">{question}</h3>
      {detail && <p className="whitespace-pre-wrap break-words text-muted-foreground">{detail}</p>}
      <form className="flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); next(draft); }}>
        <fieldset key={id} aria-labelledby={headingId} disabled={busy} className="flex min-w-0 flex-col gap-1.5">
          {options?.map(({ label, description }, index) => (
            <Button key={index} type="button" aria-label={description ? `${label} ${description}` : label}
              aria-keyshortcuts={optionKey(index)} aria-pressed={draft.picked.includes(label)}
              variant="outline" onClick={() => pick(label)}
              className="h-auto min-h-9 w-full justify-start gap-2.5 whitespace-normal px-2 py-1.5 text-left aria-pressed:border-primary/50 aria-pressed:bg-primary/10">
              <span aria-hidden="true" className="grid size-5 shrink-0 place-items-center rounded bg-muted text-xs text-muted-foreground">
                {optionKey(index)}
              </span>
              <span className="min-w-0 break-words">
                <span className="block">{label}</span>
                {description && <span className="block text-xs font-normal text-muted-foreground">{description}</span>}
              </span>
            </Button>
          ))}
          <label className="flex items-center gap-2.5 rounded-lg border bg-background px-2 focus-within:border-ring">
            <span aria-hidden="true" className="grid size-5 shrink-0 place-items-center rounded bg-muted text-xs text-muted-foreground">
              {optionKey(options?.length ?? 0)}
            </span>
            <input ref={customInput} type={isSecret ? "password" : "text"} aria-label={`Answer to ${question}`}
              autoComplete={isSecret ? "off" : undefined} className="h-9 min-w-0 flex-1 bg-transparent outline-none"
              maxLength={QUESTION_ANSWER_MAX_LENGTH} placeholder={isSecret ? "Type a private answer" : "Type your own answer"}
              value={draft.text} onChange={(event) => edit({ picked: multiSelect ? draft.picked : [], text: event.currentTarget.value })} />
          </label>
        </fieldset>
        <div className="flex flex-wrap items-center gap-2">
          {step > 0 && <Button size="sm" type="button" variant="outline" disabled={busy} onClick={() => move(step - 1)}>Back</Button>}
          <Button size="sm" type="button" variant="ghost" disabled={busy} onClick={() => {
            edit(emptyDraft);
            next(emptyDraft, true);
          }}>Skip question</Button>
          <Button size="sm" className="ml-auto" type="submit" disabled={busy || answerOf(draft, multiSelect).length === 0}>
            {step < lastStep ? "Next" : "Submit answers"}
          </Button>
        </div>
      </form>
    </section>
  );
}
