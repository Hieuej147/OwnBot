import { ACP_PROVIDER_ARGS, OPENCODE_SHARED_MODE, type ProviderId, type ProviderSessionFactory } from "@ownbot/adapter-kit";
import { claudeSession } from "./claude.ts";
import { codexSession } from "./codex.ts";
import { acpSession } from "./acp.ts";
import { museSession } from "./muse.ts";
import { piSession } from "./pi.ts";

/**
 * Maps each provider to its protocol adapter and supplies the arguments for starting ACP servers.
 */
export const PROVIDER_SESSIONS: Partial<Record<ProviderId, ProviderSessionFactory>> = {
  claude: claudeSession,
  codex: codexSession,
  opencode: acpSession(ACP_PROVIDER_ARGS.opencode, { sharedMode: OPENCODE_SHARED_MODE }),
  cursor: acpSession(ACP_PROVIDER_ARGS.cursor),
  cline: acpSession(ACP_PROVIDER_ARGS.cline),
  kimi: acpSession(ACP_PROVIDER_ARGS.kimi, { cumulativeToolArguments: true }),
  devin: acpSession(ACP_PROVIDER_ARGS.devin),
  copilot: acpSession(ACP_PROVIDER_ARGS.copilot),
  mistral: acpSession(ACP_PROVIDER_ARGS.mistral, { askingMode: "ask" }),
  hermes: acpSession(ACP_PROVIDER_ARGS.hermes),
  grok: acpSession(ACP_PROVIDER_ARGS.grok, { askingMode: "default" }),
  // Antigravity takes its folders as flags; a key signs in with its gemini-api-key method.
  antigravity: acpSession(ACP_PROVIDER_ARGS.antigravity, {
    askingMode: "default", keyMethod: "gemini-api-key", reportsMcpLoadFailure: true, failsWithWarningAnswer: true, lateContextUsage: true,
  }),
  pi: piSession(),
  inception: piSession({ provider: "inception" }),
  deepseek: piSession({ provider: "deepseek" }),
  openrouter: piSession({ provider: "openrouter" }),
  muse: museSession,
};
