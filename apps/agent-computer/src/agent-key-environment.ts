import { OPENCODE_GO_KEY } from "../../../packages/contracts/src/sandbox.ts";

export function mergeAgentKeyEnvironment<T extends string | undefined>(
  env: Readonly<Record<string, T>>, credentials: Record<string, string>,
): Record<string, string | T> {
  const config = env[OPENCODE_GO_KEY];
  const keyConfig = credentials[OPENCODE_GO_KEY];
  if (!config || !keyConfig) return { ...env, ...credentials };
  // The OpenCode Go key adds a model provider to the managed CLI config.
  const managed = JSON.parse(config);
  const { provider } = JSON.parse(keyConfig);
  return { ...env, ...credentials, [OPENCODE_GO_KEY]: JSON.stringify({ ...managed, provider: { ...managed.provider, ...provider } }) };
}
