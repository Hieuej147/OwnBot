import type { BoundaryRule, DecidingRule, PolicyContext } from "@ownbot/contracts";
import { celExpressionProblem, evaluateCel } from "./cel.ts";

/**
 * What a Boundaries rule sees (contracts BOUNDARY_FIELDS). Every field is always present, an empty
 * string when the action has none: cel-js throws on an unknown identifier and a throw is a broken
 * rule, so a rule about pages must answer false for a command rather than refuse it.
 */
export function boundaryContext(context: PolicyContext): Record<string, unknown> {
  const path = context.path ?? "";
  const name = path.split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return {
    tool: { name: context.tool },
    intent: context.intent,
    bot: { id: context.botId },
    actor: { id: context.userId },
    initiator: { kind: context.initiator },
    page: { host: context.host ?? "" },
    mcp: { server: context.server ?? "" },
    composio: { toolkit: context.composioToolkit ?? "" },
    file: { path, name, extension: dot > 0 ? name.slice(dot + 1).toLowerCase() : "" },
    command: context.command ?? "",
  };
}

const NEUTRAL: Record<string, unknown> = boundaryContext({ tool: "", intent: "read", initiator: "person", botId: "", userId: "" });

/** Why an expression cannot be saved as a Boundaries rule, or null when it can. */
export function boundaryExpressionProblem(expression: string): string | null {
  return celExpressionProblem(expression, NEUTRAL);
}

export interface BoundaryHit {
  rule: DecidingRule;
  /** The rule did not evaluate to true or false; it counts as a match (fail-closed). */
  broken: boolean;
}

/**
 * The first rule, by id, that matches the action; a broken rule matches (a typo must block rather
 * than leave a deployment believing it forbids something it does not). Null when none matches.
 */
export function boundaryHit(rules: readonly BoundaryRule[], context: Record<string, unknown>): BoundaryHit | null {
  for (const rule of [...rules].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const result = evaluateCel(rule.expression, context);
    if (result === false) continue;
    return { rule: { id: rule.id, label: rule.label }, broken: result === "broken" };
  }
  return null;
}

/** A refusal a person, and the bot, can act on: what was refused and by which rule. */
export function describeBoundaryRefusal(context: PolicyContext, hit: BoundaryHit): string {
  // Never the command line: the reason is kept in the audit trail, which holds no arguments.
  const what = context.command !== undefined
    ? `this command (${context.tool})`
    : context.path
      ? `${context.tool} on ${context.path}`
      : context.server
        ? `${context.tool} on ${context.server}`
        : context.host
          ? `${context.tool} on ${context.host}`
          : context.tool;
  const rule = hit.broken ? `the rule "${hit.rule.label}", which is broken and so refuses everything until it is fixed` : `the rule "${hit.rule.label}"`;
  return `This deployment's Boundaries do not allow ${what}: it is blocked by ${rule}.`;
}
