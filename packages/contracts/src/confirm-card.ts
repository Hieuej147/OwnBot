import { z } from "zod";
import { TOOL_ARGUMENTS_MAX_BYTES } from "./events.ts";

export const ASK_UI_TOOL = "ask_ui";
/** Reserved action id for a typed reply instead of a button; never a card action. */
export const CONFIRM_TEXT_ACTION = "_text";
export const CONFIRM_TEXT_MAX_LENGTH = 4_000;

// Bounds for a card. Cards already stored in run_interrupts were accepted under these same
// bounds, so they stay readable and answerable.
const CARD = { id: 64, title: 200, label: 120, value: 2_000, preview: 8_000, actions: 4, fields: 8, options: 50 } as const;
const RESERVED_KEYS = new Set([CONFIRM_TEXT_ACTION, "__proto__", "constructor", "prototype"]);

/** An action or select id: printable, no spaces, and never a reserved or prototype key. */
const CardIdSchema = z.string().min(1).max(CARD.id)
  .refine((id) => /^[\p{L}\p{N}_.:-]+$/u.test(id) && !RESERVED_KEYS.has(id), "Use a short id of letters, digits, _ . : or -");
const text = (max: number) => z.string().trim().min(1).max(max).refine((value) => !value.includes("\0"));
const LabelSchema = text(CARD.label);

const FieldSchema = z.union([
  z.object({ label: LabelSchema, value: text(CARD.value) }).strict(),
  z.object({
    label: LabelSchema,
    select: CardIdSchema,
    options: z.array(LabelSchema).min(1).max(CARD.options)
      .refine((options) => new Set(options).size === options.length, "Each option must be different"),
  }).strict(),
]);

const ActionSchema = z.object({
  id: CardIdSchema,
  label: LabelSchema,
  style: z.enum(["primary", "secondary", "danger"]).optional(),
  confirm: z.boolean().optional().describe("Ask the person again before this action runs."),
}).strict();

export const ConfirmBlockSchema = z.object({
  type: z.literal("confirm"),
  title: text(CARD.title).describe("Heading that says what the person is deciding."),
  fields: z.array(FieldSchema).max(CARD.fields).optional().describe("Facts to show, or choices the person picks from."),
  preview: text(CARD.preview).optional().describe("Longer text shown under the fields, such as a draft."),
  actions: z.array(ActionSchema).min(1).max(CARD.actions).describe("Buttons the person can press."),
}).strict().superRefine(({ actions, fields }, ctx) => {
  if (new Set(actions.map(({ id }) => id)).size !== actions.length) {
    ctx.addIssue({ code: "custom", path: ["actions"], message: "Action IDs must be unique" });
  }
  const keys = fields?.flatMap((field) => "select" in field ? [field.select] : []) ?? [];
  if (new Set(keys).size !== keys.length) {
    ctx.addIssue({ code: "custom", path: ["fields"], message: "Select IDs must be unique" });
  }
});

export const AskUiArgsSchema = z.object({
  block: ConfirmBlockSchema.describe("Confirmation card to show, including its heading and actions."),
}).strict()
  .refine((args) => new TextEncoder().encode(JSON.stringify(args)).length <= TOOL_ARGUMENTS_MAX_BYTES, "Confirm card is too large");
export type ConfirmBlock = z.infer<typeof ConfirmBlockSchema>;

export const AnswerConfirmBodySchema = z.union([
  z.object({ actionId: CardIdSchema, values: z.record(CardIdSchema, LabelSchema) }).strict(),
  z.object({ actionId: z.literal(CONFIRM_TEXT_ACTION), text: z.string().trim().min(1).max(CONFIRM_TEXT_MAX_LENGTH) }).strict(),
]);
export type AnswerConfirmBody = z.infer<typeof AnswerConfirmBodySchema>;
export type ConfirmAnswer = { status: "answered" } & AnswerConfirmBody;

/** Verify an answer against the stored card before recording it. */
export function confirmAnswer(block: ConfirmBlock, body: AnswerConfirmBody): ConfirmAnswer | undefined {
  if ("text" in body) return { status: "answered", ...body };
  if (!block.actions.some(({ id }) => id === body.actionId)) return;
  const fields = block.fields?.filter((field) => "select" in field) ?? [];
  if (Object.keys(body.values).length !== fields.length || !fields.every(({ select, options }) =>
    Object.hasOwn(body.values, select) && options.includes(body.values[select]!))) return;
  return { status: "answered", ...body };
}
