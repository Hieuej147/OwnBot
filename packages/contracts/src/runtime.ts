/**
 * What runs a bot's turns: "agui_remote" = an
 * external AG-UI endpoint the server relays, and "cli" = a provider's CLI agent.
 */
export const RUNTIME_KINDS = ["agui_remote", "cli"] as const;
export type RuntimeKind = (typeof RUNTIME_KINDS)[number];
