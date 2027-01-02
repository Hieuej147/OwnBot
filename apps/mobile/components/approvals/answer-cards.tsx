import {
  CONFIRM_TEXT_ACTION, CONFIRM_TEXT_MAX_LENGTH, QUESTION_ANSWER_MAX_LENGTH,
  type AnswerQuestionBody, type ConfirmBlock, type InterruptQuestions,
} from "@ownbot/contracts";
import { useState, type ReactNode, type Ref } from "react";
import { View, type TextInputInstance, type TextInputProps } from "react-native";
import { Text, TextInput } from "../shared/text";
import { Checkable } from "../content/checkable";
import { Button } from "../shared/button";
import { Icon } from "../shared/icon";

/** One request. It has no frame of its own, because the panel around it is already one. */
export function Card({ title, children, testID }: { title: string; children: ReactNode; testID: string }) {
  return <View testID={testID} className="gap-2.5">
    <View className="flex-row items-center gap-1.5">
      <Icon name="lock" size={16} className="text-waiting" />
      <Text className="text-sm font-medium text-waiting">Needs your answer</Text>
    </View>
    <Text accessibilityRole="header" className="text-lg font-semibold text-foreground">{title}</Text>
    {children}
  </View>;
}

export function AnswerInput(props: TextInputProps & { ref?: Ref<TextInputInstance> }) {
  return <TextInput placeholderTextColorClassName="accent-muted-foreground" {...props}
    className="min-h-12 rounded-xl border border-border bg-card px-3 py-2 text-base text-foreground" />;
}
export const answerActions = "flex-row flex-wrap gap-2 pt-1";

type Draft = { picked: string[]; text: string };
const empty: Draft = { picked: [], text: "" };
function valueOf(draft: Draft, multiple: boolean | undefined) {
  const text = draft.text.trim();
  if (!multiple || draft.picked.length === 0) return text || draft.picked[0] || null;
  return text && !draft.picked.includes(text) ? [...draft.picked, text] : draft.picked;
}

export function QuestionCard({ questions, busy, answer }: {
  questions: InterruptQuestions; busy: boolean; answer: (body: AnswerQuestionBody) => void;
}) {
  const [page, setPage] = useState(0);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map());
  const last = questions.length - 1;
  const step = Math.min(page, last);
  const current = questions[step]!;
  const { id, question, header, detail, isSecret, multiSelect, options } = current;
  const draft = drafts.get(id) ?? empty;
  const edit = (value: Draft) => setDrafts((previous) => new Map(previous).set(id, value));
  function next(value: Draft) {
    if (busy) return;
    edit(value);
    if (step < last) {
      setPage(step + 1);
      return;
    }
    const answers = questions.map((entry) => ({ questionId: entry.id,
      answer: valueOf(entry.id === id ? value : drafts.get(entry.id) ?? empty, entry.multiSelect) }));
    answer(answers.some((entry) => entry.answer !== null) ? { answers } : { skipped: true });
  }

  return <Card title={question} testID="question-card">
    {(header || last > 0) && <Text accessibilityLiveRegion="polite" className="text-muted-foreground">
      {[header, last > 0 ? `Question ${step + 1} of ${questions.length}` : undefined].filter(Boolean).join(" · ")}
    </Text>}
    {detail && <Text selectable className="text-muted-foreground">{detail}</Text>}
    {options?.map(({ label, description }) => <Checkable key={label} label={label} description={description}
      checked={draft.picked.includes(label)} role={multiSelect ? "checkbox" : "radio"} disabled={busy}
      onPress={() => {
        if (!multiSelect) next({ picked: [label], text: "" });
        else edit({ ...draft, picked: draft.picked.includes(label) ? draft.picked.filter((option) => option !== label) : [...draft.picked, label] });
      }} />)}
    <AnswerInput key={id} accessibilityLabel="Your answer" testID="question-input" value={draft.text}
      onChangeText={(text) => edit({ picked: multiSelect ? draft.picked : [], text })} editable={!busy}
      autoComplete="off" importantForAutofill="no" autoCapitalize={isSecret ? "none" : "sentences"} secureTextEntry={!!isSecret}
      maxLength={QUESTION_ANSWER_MAX_LENGTH} placeholder={isSecret ? "Type a private answer" : "Type your own answer"} />
    <View className={answerActions}>
      {step > 0 && <Button label="Back" secondary disabled={busy} onPress={() => setPage(step - 1)} />}
      <Button label="Skip question" secondary disabled={busy} onPress={() => next(empty)} />
      {last > 0 && <Button label="Skip all" secondary disabled={busy} onPress={() => answer({ skipped: true })} />}
      <Button label={step < last ? "Next" : "Submit answers"} testID="question-submit" disabled={busy || valueOf(draft, multiSelect) === null}
        onPress={() => next(draft)} />
    </View>
  </Card>;
}

export function ConfirmCard({ block, busy, answer }: { block: ConfirmBlock; busy: boolean; answer: (body: AnswerQuestionBody) => void }) {
  const [choices, setChoices] = useState<ReadonlyMap<string, string>>(new Map());
  const [confirming, setConfirming] = useState<ConfirmBlock["actions"][number]>();
  const [text, setText] = useState("");
  function respond(action: ConfirmBlock["actions"][number]) {
    const values = Object.fromEntries(block.fields?.flatMap((field) => "select" in field
      ? [[field.select, choices.get(field.select) ?? field.options[0]!]] : []) ?? []);
    answer({ actionId: action.id, values });
  }
  return <Card title={block.title} testID="confirm-card">
    {block.fields?.map((field, index) => <View key={index} className="gap-1">
      <Text className="font-semibold text-muted-foreground">{field.label}</Text>
      {"select" in field ? field.options.map((option, optionIndex) => <Checkable key={option} label={option}
        disabled={busy || !!confirming} checked={choices.has(field.select) ? choices.get(field.select) === option : optionIndex === 0}
        role="radio" onPress={() => setChoices((old) => new Map(old).set(field.select, option))} />)
        : <Text selectable className="text-foreground">{field.value}</Text>}
    </View>)}
    {block.preview && <Text selectable className="rounded-lg bg-muted p-2.5 text-foreground">{block.preview}</Text>}
    {confirming ? <>
      <Text accessibilityLiveRegion="polite" className="text-foreground">Confirm {confirming.label}?</Text>
      <View className={answerActions}>
        <Button label="Cancel" secondary disabled={busy} onPress={() => setConfirming(undefined)} />
        <Button label="Confirm" disabled={busy} onPress={() => respond(confirming)} />
      </View>
    </> : <>
      <AnswerInput accessibilityLabel="Write a reply" placeholder="Write a reply" maxLength={CONFIRM_TEXT_MAX_LENGTH}
        value={text} onChangeText={setText} editable={!busy} />
      <View className={answerActions}>
        <Button label="Send reply" secondary disabled={busy || !text.trim()} onPress={() => answer({ actionId: CONFIRM_TEXT_ACTION, text: text.trim() })} />
        <Button label="Skip" secondary disabled={busy} onPress={() => answer({ skipped: true })} />
        {[...block.actions].reverse().map((action) => <Button key={action.id} label={action.label} secondary={action.style !== "primary"}
          disabled={busy} onPress={() => action.confirm || action.style === "danger" ? setConfirming(action) : respond(action)} />)}
      </View>
    </>}
  </Card>;
}
