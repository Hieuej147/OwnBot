import { z } from "zod";

export const A2UI_MAX_BYTES = 256 * 1024;
export const A2UI_MAX_FUNCTION_DEPTH = 6;
export const A2UI_MAX_FUNCTIONS = 200;
export const invalidA2uiText = /[\u0000\p{Surrogate}]/u;
export const unsafeKey = (key: string) => key === "__proto__" || key === "constructor" || key === "prototype";
export const pointerSegments = (path: string) => path.replace(/^\//, "").split("/").map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
export const invalidIdentifier = /[\p{Cc}\p{Surrogate}]/u;
export const pointer = z.string().max(512).refine(
  (path) => !invalidIdentifier.test(path) && !/~(?![01])/.test(path) && !pointerSegments(path).some(unsafeKey),
  "Use a safe JSON Pointer.",
);
export const binding = z.object({ path: pointer }).strict();
const absolutePath = pointer.refine((path) => path.startsWith("/"), "Use an absolute data model path.");
const writePath = absolutePath.refine((path) => path !== "/", "Use an absolute path to a model entry.");

export function hasDataKey(container: object, key: string) {
  return Object.hasOwn(container, key) && (!Array.isArray(container) || /^(0|[1-9]\d*)$/.test(key));
}

export function readPointer(path: string, model: unknown, scope: unknown, nested: boolean) {
  if (path === "") return scope;
  if (!nested && !path.startsWith("/")) return undefined;
  let current = path.startsWith("/") ? model : scope;
  for (const part of pointerSegments(path)) {
    if (unsafeKey(part) || !current || typeof current !== "object" || !hasDataKey(current, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function safeModelValue(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return !invalidA2uiText.test(value);
  if (typeof value === "number") return Number.isFinite(value);
  if (value === null || typeof value === "boolean") return true;
  if (depth >= 12 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.every((item) => safeModelValue(item, depth + 1));
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Object.entries(value)
    .every(([key, entry]) => !unsafeKey(key) && !invalidA2uiText.test(key) && safeModelValue(entry, depth + 1));
}

const returnType = z.enum(["string", "number", "boolean", "array", "object", "any", "void"]);
const namedArgs = z.record(z.string().refine((key) => !unsafeKey(key), "Use a safe argument name."), z.unknown());
const callShape = z.object({ call: z.string(), args: namedArgs, returnType: returnType.optional() }).strict();
const finite = z.number().finite();
const digits = z.number().int().min(0).max(20);
const fieldKey = z.string().min(1).max(512)
  .refine((field) => !unsafeKey(field) && !invalidIdentifier.test(field), "Use a safe array item key.");
const literal = z.custom<unknown>((value) => !isA2uiCall(value) && !hasPath(value) && safeModelValue(value), "Use a safe JSON literal.");

function hasPath(value: unknown): value is { path: unknown } {
  return value !== null && typeof value === "object" && Object.hasOwn(value, "path");
}

export function isA2uiCall(value: unknown): value is z.infer<typeof callShape> {
  return value !== null && typeof value === "object" && Object.hasOwn(value, "call");
}

function dynamicArgument<T extends z.ZodTypeAny>(schema: T, nested: z.ZodTypeAny) {
  return z.union([schema, binding, nested]);
}

function valueArguments(nested: z.ZodTypeAny) {
  const number = dynamicArgument(finite, nested);
  const boolean = dynamicArgument(z.boolean(), nested);
  const value = dynamicArgument(literal, nested);
  const pair = z.object({ a: number, b: number }).strict();
  const boolPair = z.object({ a: boolean, b: boolean }).strict();
  return {
    add: pair, subtract: pair, multiply: pair, divide: pair, min: pair, max: pair,
    round: z.object({ value: number, digits: dynamicArgument(digits, nested) }).strict(),
    formatNumber: z.object({ value: number, digits: dynamicArgument(digits, nested).optional() }).strict(),
    formatCurrency: z.object({ value: number, currency: dynamicArgument(z.string().regex(/^[A-Z]{3}$/), nested) }).strict(),
    concat: z.object({ values: dynamicArgument(z.array(value), nested) }).strict(),
    if: z.object({ condition: boolean, then: value, else: value }).strict(),
    equals: z.object({ a: value, b: value }).strict(),
    greaterThan: pair, lessThan: pair,
    and: boolPair, or: boolPair, not: z.object({ value: boolean }).strict(),
    length: z.object({ path: pointer }).strict(),
    sum: z.object({ path: pointer, field: dynamicArgument(fieldKey, nested).optional() }).strict(),
  };
}

function validateArguments(args: unknown, schema: z.ZodTypeAny, context: z.RefinementCtx) {
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    for (const issue of parsed.error.issues.slice(0, 8)) {
      context.addIssue({ ...issue, path: ["args", ...issue.path] });
    }
  }
}

function valueCalls(depth: number) {
  const args = valueArguments(depth > 1 ? valueCalls(depth - 1) : callShape.superRefine((_, context) => {
    context.addIssue({ code: "custom", message: "Use at most six nested function levels." });
  }));
  return callShape.superRefine((value, context) => {
    if (!Object.hasOwn(args, value.call)) {
      context.addIssue({ code: "custom", path: ["call"], message: "Use a value function from ui_show help.local." });
      return;
    }
    validateArguments(value.args, args[value.call as keyof typeof args], context);
  });
}

export const a2uiValueCall = valueCalls(A2UI_MAX_FUNCTION_DEPTH);
const actionValues = valueCalls(A2UI_MAX_FUNCTION_DEPTH - 1);
const actionValue = dynamicArgument(literal, actionValues);
const actionNumber = dynamicArgument(finite, actionValues);
const actionArgs = {
  setValue: z.object({ path: writePath, value: actionValue }).strict(),
  toggle: z.object({ path: writePath }).strict(),
  increment: z.object({ path: writePath, by: actionNumber, min: actionNumber.optional(), max: actionNumber.optional() }).strict(),
  appendValue: z.object({ path: writePath, value: actionValue }).strict(),
  removeIndex: z.object({ path: writePath, index: dynamicArgument(z.number().int().nonnegative().safe(), actionValues) }).strict(),
};
export const a2uiLocalAction = callShape.superRefine((value, context) => {
  if (!Object.hasOwn(actionArgs, value.call)) {
    context.addIssue({ code: "custom", path: ["call"], message: "Use a local action from ui_show help.local." });
    return;
  }
  validateArguments(value.args, actionArgs[value.call as keyof typeof actionArgs], context);
});
export type A2uiLocalAction = z.infer<typeof a2uiLocalAction>;

export function countA2uiCalls(call: z.infer<typeof callShape>): number {
  let count = 1;
  for (const [key, value] of Object.entries(call.args)) {
    if (isA2uiCall(value)) count += countA2uiCalls(value);
    else if (call.call === "concat" && key === "values" && Array.isArray(value)) {
      for (const entry of value) if (isA2uiCall(entry)) count += countA2uiCalls(entry);
    }
  }
  return count;
}

type Model = Record<string, unknown>;
type Evaluation = { model: Model; scope: unknown; nested: boolean; locale: string | undefined };
const numeric = (value: unknown) => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  // Number TextFields store drafts as strings.
  if (typeof value === "string" && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
};
const scalar = (value: unknown) => typeof value === "string" || typeof value === "number" || typeof value === "boolean";

// Building a formatter costs far more than using one, and visuals recompute on every input change.
const formats = new Map<string, Intl.NumberFormat>();
function numberFormat(locale: string | undefined, currency: string | undefined, places: number | undefined) {
  const key = `${locale ?? ""}|${currency ?? ""}|${places ?? ""}`;
  let format = formats.get(key);
  if (!format) {
    if (formats.size >= 64) formats.clear();
    format = new Intl.NumberFormat(locale, currency ? { style: "currency", currency }
      : places === undefined ? undefined : { minimumFractionDigits: places, maximumFractionDigits: places });
    formats.set(key, format);
  }
  return format;
}

function argument(value: unknown, state: Evaluation): unknown {
  if (isA2uiCall(value)) return evaluate(value, state);
  if (hasPath(value)) return typeof value.path === "string" ? readPointer(value.path, state.model, state.scope, state.nested) : undefined;
  return value;
}

function evaluate({ call, args }: z.infer<typeof callShape>, state: Evaluation): unknown {
  const arg = (key: string) => argument(args[key], state);
  switch (call) {
    case "if": {
      const condition = arg("condition");
      return typeof condition === "boolean" ? arg(condition ? "then" : "else") : undefined;
    }
    case "concat": {
      const raw = args.values;
      const values = Array.isArray(raw) ? raw.map((value) => argument(value, state)) : arg("values");
      if (!Array.isArray(values)) return undefined;
      let text = "";
      for (const value of values) {
        if (value != null && !scalar(value)) return undefined;
        text += value ?? "";
        if (text.length > 16_000) return undefined;
      }
      return text;
    }
    case "not": {
      const value = arg("value");
      return typeof value === "boolean" ? !value : undefined;
    }
    case "and": case "or": {
      const a = arg("a");
      if (typeof a !== "boolean") return undefined;
      if (call === "and" ? !a : a) return a;
      const b = arg("b");
      return typeof b === "boolean" ? b : undefined;
    }
    case "equals": {
      const a = arg("a");
      const b = arg("b");
      return a === undefined || b === undefined ? undefined : a === b;
    }
    case "length": case "sum": {
      if (typeof args.path !== "string") return undefined;
      const array = readPointer(args.path, state.model, state.scope, state.nested);
      if (!Array.isArray(array)) return undefined;
      if (call === "length") return array.length;
      const field = fieldKey.safeParse(arg("field"));
      if (args.field !== undefined && !field.success) return undefined;
      let total = 0;
      for (const entry of array) {
        const value: unknown = field.success
          ? entry && typeof entry === "object" && hasDataKey(entry, field.data) ? entry[field.data] : undefined
          : entry;
        const number = numeric(value);
        if (number === undefined) return undefined;
        total += number;
      }
      return Number.isFinite(total) ? total : undefined;
    }
    case "round": case "formatNumber": case "formatCurrency": {
      const value = numeric(arg("value"));
      if (value === undefined) return undefined;
      if (call === "formatCurrency") {
        const currency = arg("currency");
        return typeof currency === "string" && /^[A-Z]{3}$/.test(currency)
          ? numberFormat(state.locale, currency, undefined).format(value) : undefined;
      }
      const places = numeric(arg("digits"));
      if (args.digits !== undefined && !digits.safeParse(places).success) return undefined;
      if (call === "round") return places === undefined ? undefined : Number(value.toFixed(places));
      return numberFormat(state.locale, undefined, places).format(value);
    }
  }
  const a = numeric(arg("a"));
  const b = numeric(arg("b"));
  if (a === undefined || b === undefined) return undefined;
  let result: number;
  switch (call) {
    case "add": result = a + b; break;
    case "subtract": result = a - b; break;
    case "multiply": result = a * b; break;
    case "divide": result = a / b; break;
    case "min": return Math.min(a, b);
    case "max": return Math.max(a, b);
    case "greaterThan": return a > b;
    case "lessThan": return a < b;
    default: return undefined;
  }
  return Number.isFinite(result) ? result : undefined;
}

export function evaluateA2uiValue(call: z.infer<typeof a2uiValueCall>, model: Model, locale?: string, scope: unknown = model, nested = false) {
  return evaluate(call, { model, locale, scope, nested });
}

// Copy only the containers on the path. Mobile does not require structuredClone.
export function setA2uiModelValue(model: Model, path: string, value: unknown): Model | null {
  if (!absolutePath.safeParse(path).success || !safeModelValue(value)) return null;
  const segments = pointerSegments(path);
  function write(parent: Model, index: number): Model | null {
    const key = segments[index]!;
    const exists = hasDataKey(parent, key);
    if (!exists && (Array.isArray(parent) || index < segments.length - 1)) return null;
    let next = value;
    if (index < segments.length - 1) {
      const child = parent[key];
      if (!child || typeof child !== "object") return null;
      next = write(child as Model, index + 1);
      if (!next) return null;
    }
    if (Array.isArray(parent)) {
      const copy: unknown[] = parent.slice();
      copy[Number(key)] = next;
      return copy as unknown as Model;
    }
    return { ...parent, [key]: next };
  }
  return write(model, 0);
}

export function applyA2uiLocalAction(action: A2uiLocalAction, model: Model, locale?: string): Model {
  const { call, args } = action;
  const destination = writePath.safeParse(args.path);
  if (!destination.success) return model;
  const path = destination.data;
  const current = readPointer(path, model, model, false);
  const arg = (key: string) => argument(args[key], { model, scope: model, nested: false, locale });
  let value: unknown;
  switch (call) {
    case "setValue": value = arg("value"); break;
    case "toggle": if (typeof current === "boolean") value = !current; break;
    case "increment": {
      const by = numeric(arg("by"));
      const min = args.min === undefined ? -Infinity : numeric(arg("min"));
      const max = args.max === undefined ? Infinity : numeric(arg("max"));
      if (typeof current === "number" && by !== undefined && min !== undefined && max !== undefined && min <= max) {
        value = Math.min(max, Math.max(min, current + by));
      }
      break;
    }
    case "appendValue": {
      const item = arg("value");
      if (Array.isArray(current) && item !== undefined) value = [...current, item];
      break;
    }
    case "removeIndex": {
      const index = numeric(arg("index"));
      if (Array.isArray(current) && index !== undefined && Number.isInteger(index) && index >= 0 && index < current.length) {
        value = [...current.slice(0, index), ...current.slice(index + 1)];
      }
      break;
    }
  }
  if (value === undefined) return model;
  const next = setA2uiModelValue(model, path, value);
  return next && safeModelValue(next) && new TextEncoder().encode(JSON.stringify(next)).length <= A2UI_MAX_BYTES ? next : model;
}
