import {
  CONFIRM_TEXT_ACTION, CONFIRM_TEXT_MAX_LENGTH, QUESTION_ANSWER_MAX_LENGTH,
  type AnswerQuestionBody, type ConfirmBlock, type InterruptQuestions,
} from "@ownbot/contracts";
import { useState, type ReactNode, type Ref } from "react";
import { StyleSheet, Text, TextInput, View, type TextInputInstance, type TextInputProps } from "react-native";
import { useTheme } from "../../lib/appearance/theme";
import { Checkable } from "../content/checkable";
import { Button } from "../shared/button";

export function Card({ title, children, testID }: { title: string; children: ReactNode; testID: string }) {
  const theme = useTheme();
  return <View testID={testID} style={[styles.card, { borderColor: theme.border, backgroundColor: theme.card }]}>
    <Text accessibilityRole="header" style={{ color: theme.text, fontSize: 16, fontWeight: "600" }}>{title}</Text>
    {children}
  </View>;
}

export function AnswerInput(props: TextInputProps & { ref?: Ref<TextInputInstance> }) {
  const theme = useTheme();
  return <TextInput placeholderTextColor={theme.secondary} {...props} style={[styles.input, {
    borderColor: theme.border, color: theme.text, backgroundColor: theme.background,
  }]} />;
}
export const answerActions = { flexDirection: "row", flexWrap: "wrap", gap: 8 } as const;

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
  const theme = useTheme();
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
    {(header || last > 0) && <Text accessibilityLiveRegion="polite" style={{ color: theme.secondary }}>
      {[header, last > 0 ? `Question ${step + 1} of ${questions.length}` : undefined].filter(Boolean).join(" · ")}
    </Text>}
    {detail && <Text selectable style={{ color: theme.secondary }}>{detail}</Text>}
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
    <View style={answerActions}>
      {step > 0 && <Button label="Back" secondary disabled={busy} onPress={() => setPage(step - 1)} />}
      <Button label="Skip question" secondary disabled={busy} onPress={() => next(empty)} />
      {last > 0 && <Button label="Skip all" secondary disabled={busy} onPress={() => answer({ skipped: true })} />}
      <Button label={step < last ? "Next" : "Submit answers"} testID="question-submit" disabled={busy || valueOf(draft, multiSelect) === null}
        onPress={() => next(draft)} />
    </View>
  </Card>;
}

export function ConfirmCard({ block, busy, answer }: { block: ConfirmBlock; busy: boolean; answer: (body: AnswerQuestionBody) => void }) {
  const theme = useTheme();
  const [choices, setChoices] = useState<ReadonlyMap<string, string>>(new Map());
  const [confirming, setConfirming] = useState<ConfirmBlock["actions"][number]>();
  const [text, setText] = useState("");
  function respond(action: ConfirmBlock["actions"][number]) {
    const values = Object.fromEntries(block.fields?.flatMap((field) => "select" in field
      ? [[field.select, choices.get(field.select) ?? field.options[0]!]] : []) ?? []);
    answer({ actionId: action.id, values });
  }
  return <Card title={block.title} testID="confirm-card">
    {block.fields?.map((field, index) => <View key={index} style={{ gap: 4 }}>
      <Text style={{ color: theme.secondary, fontWeight: "600" }}>{field.label}</Text>
      {"select" in field ? field.options.map((option, optionIndex) => <Checkable key={option} label={option}
        disabled={busy || !!confirming} checked={choices.has(field.select) ? choices.get(field.select) === option : optionIndex === 0}
        role="radio" onPress={() => setChoices((old) => new Map(old).set(field.select, option))} />)
        : <Text selectable style={{ color: theme.text }}>{field.value}</Text>}
    </View>)}
    {block.preview && <Text selectable style={[styles.preview, { color: theme.text, backgroundColor: theme.muted }]}>{block.preview}</Text>}
    {confirming ? <>
      <Text accessibilityLiveRegion="polite" style={{ color: theme.text }}>Confirm {confirming.label}?</Text>
      <View style={answerActions}>
        <Button label="Cancel" secondary disabled={busy} onPress={() => setConfirming(undefined)} />
        <Button label="Confirm" disabled={busy} onPress={() => respond(confirming)} />
      </View>
    </> : <>
      <AnswerInput accessibilityLabel="Write a reply" placeholder="Write a reply" maxLength={CONFIRM_TEXT_MAX_LENGTH}
        value={text} onChangeText={setText} editable={!busy} />
      <View style={answerActions}>
        <Button label="Send reply" secondary disabled={busy || !text.trim()} onPress={() => answer({ actionId: CONFIRM_TEXT_ACTION, text: text.trim() })} />
        <Button label="Skip" secondary disabled={busy} onPress={() => answer({ skipped: true })} />
        {[...block.actions].reverse().map((action) => <Button key={action.id} label={action.label} secondary={action.style !== "primary"}
          disabled={busy} onPress={() => action.confirm || action.style === "danger" ? setConfirming(action) : respond(action)} />)}
      </View>
    </>}
  </Card>;
}

const styles = StyleSheet.create({
  card: { gap: 9, borderRadius: 12, borderWidth: 1, padding: 12 },
  input: { borderWidth: 1, borderRadius: 8, minHeight: 48, paddingHorizontal: 12, paddingVertical: 8, fontSize: 16 },
  preview: { padding: 10, borderRadius: 8 },
});
