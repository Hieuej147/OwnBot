export const boundedIntegerSetting = (value: string | undefined, fallback: number, min: number, max: number, name: string): number => {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return parsed;
};

const DEFAULT_IDLE_MINUTES = 30;
export const SANDBOX_IDLE_MS = DEFAULT_IDLE_MINUTES * 60_000;

export function parseSandboxIdleMs(value: string | undefined): number {
  return boundedIntegerSetting(value, DEFAULT_IDLE_MINUTES, 5, 240, "SANDBOX_IDLE_MINUTES") * 60_000;
}
