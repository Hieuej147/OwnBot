import { evaluate, parse } from "cel-js";

/**
 * String helpers registered as CEL globals (OpenBot server/src/computer/policy.ts, MIT): cel-js 0.8.2
 * has no string methods, so `contains(command, "rm -rf")` and `matches(file.name, "^\\.env")` are
 * how a rule looks inside text. Both ignore case: "never run RM -RF" is the same rule.
 */
const FUNCTIONS: Record<string, CallableFunction> = {
  contains: (haystack: unknown, needle: unknown) => String(haystack).toLowerCase().includes(String(needle).toLowerCase()),
  matches: (value: unknown, pattern: unknown) => {
    let regex: RegExp;
    try {
      regex = new RegExp(String(pattern), "i");
    } catch {
      // A pattern that does not compile is a broken rule, never a quiet "no match".
      throw new Error(`not a valid pattern: ${String(pattern)}`);
    }
    return regex.test(String(value));
  },
};

/** true or false, or broken: the expression threw or answered something that is not a boolean. */
export type CelResult = boolean | "broken";

/**
 * Evaluates one expression against a context. Never throws. A string, a number or null is not an
 * answer to "does this rule apply" (a label typed where an expression belongs is valid CEL), so it is
 * broken like a throw; the caller decides what broken means for its list.
 */
export function evaluateCel(expression: string, context: Record<string, unknown>): CelResult {
  try {
    const result = evaluate(expression, context, FUNCTIONS);
    return typeof result === "boolean" ? result : "broken";
  } catch {
    return "broken";
  }
}

/**
 * Why an expression cannot be a rule, or null when it can: it must parse, and answer true or false
 * for an action that has every field empty (so a misspelt field or a label is caught before it is
 * saved, rather than refusing every action once it is).
 */
export function celExpressionProblem(expression: string, neutral: Record<string, unknown>): string | null {
  const parsed = parse(expression);
  if (!parsed.isSuccess) return `It is not a valid expression: ${parsed.errors.join("; ")}`;
  try {
    const result = evaluate(parsed.cst, neutral, FUNCTIONS);
    return typeof result === "boolean" ? null : "It must answer true or false, not a value.";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // cel-js appends the whole context to an unknown identifier: keep the first part only.
    return `It cannot be evaluated: ${message.split(" in context")[0]}`;
  }
}
