import { CreateElicitationRequest, ElicitationPropertySchema, MultiSelectItems, type CreateElicitationResponse, type ElicitationContentValue, type EnumOption } from "@agentclientprotocol/sdk";
import { InterruptQuestionsSchema, type CliQuestionResult, type InterruptQuestions } from "@ownbot/adapter-kit";

const untitled = (values: string[]): EnumOption[] => values.map((value) => ({ const: value, title: value }));
const yesNo: EnumOption[] = [{ const: "true", title: "Yes" }, { const: "false", title: "No" }];
const secretField = /password|passphrase|secret|token|api[-_ ]?key|credential|private[-_ ]?key/i;

function formField(property: ElicitationPropertySchema) {
  if (ElicitationPropertySchema.isString(property)) {
    if (property.pattern != null || property.format != null) return;
    return {
      options: property.oneOf ?? (property.enum ? untitled(property.enum) : undefined),
      parse: (answer: string) => answer.length >= (property.minLength ?? 0)
        && answer.length <= (property.maxLength ?? Infinity) ? answer : undefined,
    };
  }
  if (ElicitationPropertySchema.isArray(property)) {
    const options = MultiSelectItems.isString(property.items) ? untitled(property.items.enum)
      : MultiSelectItems.isTitled(property.items) ? property.items.anyOf : undefined;
    if (!options) return;
    return {
      options, multiSelect: true,
      minItems: property.minItems ?? 0, maxItems: property.maxItems ?? Infinity,
      parse: (answer: string) => answer,
    };
  }
  if (ElicitationPropertySchema.isBoolean(property)) {
    return {
      options: yesNo,
      parse: (answer: string) => answer === "true",
    };
  }
}

export async function answerAcpQuestion(
  request: CreateElicitationRequest,
  signal: AbortSignal,
  ask: (questions: InterruptQuestions) => Promise<CliQuestionResult | undefined>,
): Promise<CreateElicitationResponse> {
  if (signal.aborted || !CreateElicitationRequest.isForm(request)) return { action: "cancel" };
  const { message, requestedSchema } = request;
  const entries = Object.entries(requestedSchema.properties ?? {});
  if (entries.length < 1 || entries.length > 4 || secretField.test(message)) return { action: "cancel" };

  const fields = entries.map(([key, property], index) => {
    if (secretField.test(key) || secretField.test(String(property.title ?? ""))) return;
    const field = formField(property);
    if (!field) return;
    const choices = field.options?.map(({ const: value, title, description }) => ({
      value, label: title.trim(), description: description ?? undefined,
    }));
    if (choices && (!choices.length || new Set(choices.map(({ label }) => label)).size !== choices.length)) return;
    return {
      ...field, key, choices,
      question: {
        id: `q${index + 1}`, header: requestedSchema.title ?? undefined,
        question: property.title ?? key,
        detail: [index === 0 ? message : undefined, property.description].filter(Boolean).join("\n") || undefined,
        options: choices?.map(({ label, description }) => ({ label, description })),
        multiSelect: field.multiSelect,
      },
    };
  });
  if (fields.some((field) => !field)) return { action: "cancel" };
  const parsed = InterruptQuestionsSchema.safeParse(fields.map((field) => field?.question));
  if (!parsed.success) return { action: "cancel" };

  const result = await ask(parsed.data);
  if (signal.aborted || !result || result.status === "expired") return { action: "cancel" };
  if (result.status === "skipped") return { action: "decline" };
  const answers = new Map(result.answers.map(({ questionId, answer }) => [questionId, answer]));
  const content: [string, ElicitationContentValue][] = [];
  for (const field of fields) {
    if (!field) continue;
    const answer = answers.get(field.question.id);
    if (answer === undefined) {
      if (requestedSchema.required?.includes(field.key)) return { action: "cancel" };
      continue;
    }
    const choice = (label: string) => field.choices?.find((option) => option.label === label)?.value;
    if (field.multiSelect) {
      const values = [...new Set(Array.isArray(answer) ? answer : [answer])].map(choice);
      if (values.length < field.minItems || values.length > field.maxItems || values.some((value) => value === undefined)) {
        return { action: "cancel" };
      }
      content.push([field.key, values.filter((value): value is string => value !== undefined)]);
    } else {
      const raw = typeof answer === "string" ? (field.choices ? choice(answer) : answer) : undefined;
      const value = raw === undefined ? undefined : field.parse(raw);
      if (value === undefined) return { action: "cancel" };
      content.push([field.key, value]);
    }
  }
  return { action: "accept", content: Object.fromEntries(content) };
}
