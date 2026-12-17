import { ThinkingLevelSchema, type ThinkingLevel } from "./schedules.ts";

const aliases = new Map<string, ThinkingLevel>([
  ["off", "none"], ["thinking", "high"], ["extra_high", "xhigh"], ["very_high", "xhigh"],
]);

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Both flat and grouped ACP selectors supply the same choices to callers. */
export function acpSelectOptions(config: readonly unknown[], ...categories: string[]) {
  return config.flatMap((value) => {
    const { id, category, type, currentValue, options } = record(value);
    if (type !== "select" || typeof id !== "string" || !categories.includes(typeof category === "string" ? category : id)) return [];
    const items = Array.isArray(options) ? options.map(record) : [];
    const choices = items.flatMap((item) => Array.isArray(item.options) ? item.options.map(record) : [item])
      .flatMap(({ value, name }) => typeof value === "string"
        ? [{ value, name: typeof name === "string" ? name : undefined }] : []);
    return [{ id, current: typeof currentValue === "string" ? currentValue : undefined, choices }];
  });
}

export const ACP_REASONING_CATEGORIES = ["thought_level", "effort", "reasoning_effort"] as const;

export function acpThinkingLevel(value: unknown): ThinkingLevel | undefined {
  if (typeof value !== "string") return;
  const wire = value.toLowerCase().replaceAll("-", "_");
  const level = ThinkingLevelSchema.safeParse(wire);
  return level.success ? level.data : aliases.get(wire);
}

/** Model metadata can advertise either wire strings or records containing a wire value. */
export function acpReasoningValues(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((item) => {
    if (typeof item === "string") return [item];
    const option = record(item);
    if (typeof option.value === "string") return [option.value];
    return typeof option.reasoningEffort === "string" ? [option.reasoningEffort] : [];
  }) : [];
}

/** Some agents publish the changed options before acknowledging the config request. */
export function acpConfigAfterChange<T>(
  result: T | null | undefined, before: T | undefined, after: T | undefined,
): T | undefined {
  return result ?? (after !== before ? after : undefined);
}
