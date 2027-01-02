import {
  IDLE_TIMEOUT_RUN_ERROR_MESSAGE,
  INTERRUPTED_RUN_ERROR_MESSAGE,
  PROVIDER_RUN_ERROR_MESSAGES,
  REFUSED_RUN_ERROR_MESSAGE,
  REMOTE_MODEL_ERROR_MESSAGES,
  REMOTE_RUN_ERROR_MESSAGE,
  REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE,
  REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE,
  SANDBOX_BUSY_RUN_ERROR_MESSAGE,
  TIMEOUT_RUN_ERROR_MESSAGE,
} from "@ownbot/contracts";

/** What went wrong, coarsely; the avatar shows a rate limit differently from any other failure. */
export type RunErrorKind = "rate-limit" | "unauthorized" | "forbidden" | "timeout" | "unavailable" | "network" | "unknown";

export interface RunErrorDescription {
  kind: RunErrorKind;
  title: string;
  /** One sentence on what the user can do. */
  hint: string;
}

const RULES: readonly { test: RegExp; description: RunErrorDescription }[] = [
  {
    test: /\b429\b|rate.?limit|too many requests/i,
    description: {
      kind: "rate-limit",
      title: "Rate limited",
      hint: "The model provider is receiving too many requests. Wait a moment, then try again.",
    },
  },
  {
    test: /\b401\b|unauthori[sz]ed/i,
    description: {
      kind: "unauthorized",
      title: "Not authorised",
      hint: "The provider or the server rejected the credentials. Check the configuration, then try again.",
    },
  },
  {
    test: /\b403\b|forbidden/i,
    description: { kind: "forbidden", title: "Access denied", hint: "The provider refused this request." },
  },
  {
    test: /timeout|timed out/i,
    description: { kind: "timeout", title: "Timed out", hint: "The bot took too long to answer. Try again." },
  },
  {
    test: /\b5\d\d\b|server error|unavailable/i,
    description: { kind: "unavailable", title: "Provider unavailable", hint: "The model provider had a problem. Try again shortly." },
  },
  {
    test: /failed to fetch|network|load failed|econnrefused/i,
    description: { kind: "network", title: "Connection problem", hint: "The server could not be reached. Check your connection." },
  },
];

/** RUN_ERROR {code: "interrupted"} always carries this fixed message (@ownbot/contracts). */
const INTERRUPTED: RunErrorDescription = {
  kind: "unknown",
  title: "Interrupted",
  hint: "The host restarted or stopped responding before the run finished. Try again.",
};

const TIMED_OUT: RunErrorDescription = {
  kind: "timeout",
  title: "Run timed out",
  hint: "The run reached its time limit. Try again.",
};

/** RUN_ERROR {code: "remote"}: the bot's external agent failed, or sent what OwnBot refuses. */
const REMOTE: RunErrorDescription = {
  kind: "unavailable",
  title: "External agent failed",
  hint: "The bot's external agent failed or sent a response that could not be used. Try again, or check the agent.",
};

const REMOTE_MODEL: ReadonlyMap<string, RunErrorDescription> = new Map([
  [REMOTE_MODEL_ERROR_MESSAGES.model_rate_limited, {
    kind: "rate-limit",
    title: "External model request limit reached",
    hint: "The external agent's model has reached its request limit. Try later or ask whoever runs the agent.",
  }],
  [REMOTE_MODEL_ERROR_MESSAGES.model_access, {
    kind: "unauthorized",
    title: "External agent could not access its model",
    hint: "Ask whoever runs the external agent to check its model access.",
  }],
  [REMOTE_MODEL_ERROR_MESSAGES.model_rejected, {
    kind: "unknown",
    title: "External model rejected the request",
    hint: "Ask whoever runs the external agent to check its model settings.",
  }],
  [REMOTE_MODEL_ERROR_MESSAGES.model_unavailable, {
    kind: "unavailable",
    title: "External model unavailable",
    hint: "Try again later or ask whoever runs the external agent.",
  }],
] satisfies [string, RunErrorDescription][]);

/** RUN_ERROR {code: "refused"}: calling the bot's external agent is not allowed. */
const REFUSED: RunErrorDescription = {
  kind: "forbidden",
  title: "External agent not allowed",
  hint: "A policy or the server's settings do not allow calling this bot's external agent. Ask the server's operator.",
};

/** RUN_ERROR {code: "provider"} of a CLI bot: fixed messages, by what the provider reported. */
const PROVIDER: ReadonlyMap<string, RunErrorDescription> = new Map([
  [PROVIDER_RUN_ERROR_MESSAGES.limit, {
    kind: "rate-limit", title: "Usage limit reached",
    hint: "The provider account has no usage left. Pick another model, add a key or plan in Settings → Providers, or try later.",
  }],
  [PROVIDER_RUN_ERROR_MESSAGES.dailyTokenLimit, {
    kind: "rate-limit", title: "Daily token limit reached",
    hint: "You used the tokens the host owner allows you for this provider today. The limit resets at midnight UTC, or ask the host owner to raise it.",
  }],
  [PROVIDER_RUN_ERROR_MESSAGES.dailyCostLimitUsd, {
    kind: "rate-limit", title: "Daily cost limit reached",
    hint: "You used the spending the host owner allows you for this provider today. The limit resets at midnight UTC, or ask the host owner to raise it.",
  }],
  [PROVIDER_RUN_ERROR_MESSAGES.signIn, {
    kind: "unauthorized", title: "Provider signed out",
    hint: "Connect the provider again in Settings → Providers, then try again.",
  }],
  [PROVIDER_RUN_ERROR_MESSAGES.model, {
    kind: "unavailable", title: "Model not available",
    hint: "The provider does not offer this bot's model. Pick another model in the bot's settings.",
  }],
  [PROVIDER_RUN_ERROR_MESSAGES.notInstalled, {
    kind: "unavailable", title: "Provider not installed",
    hint: "The bot's provider CLI is not installed, or its version was replaced by an app update. Install it in Settings → Providers.",
  }],
  [PROVIDER_RUN_ERROR_MESSAGES.computerDisconnected, {
    kind: "network", title: "Bot computer disconnected", hint: "Try again.",
  }],
  [PROVIDER_RUN_ERROR_MESSAGES.nativeToolsRequired, {
    kind: "unavailable", title: "Provider tools not allowed",
    hint: "This provider can only use its own tools. Ask the host owner to turn on Native tools for members in Settings → Providers; runs that need approval for each call cannot use it.",
  }],
  [PROVIDER_RUN_ERROR_MESSAGES.other, {
    kind: "unavailable", title: "Provider failed",
    hint: "The bot's CLI provider could not finish. Try again; details are in the server log.",
  }],
] satisfies [string, RunErrorDescription][]);

/** The bot's provider account is no longer available to this person, for example a withdrawn owner grant. */
const PROVIDER_ACCESS_LOST: RunErrorDescription = {
  kind: "unavailable", title: "Provider no longer available",
  hint: "This bot can no longer use its provider account. If the host owner shared their account, they stopped sharing it. Ask them, or connect your own account in Settings → Providers.",
};

const FALLBACK: RunErrorDescription = { kind: "unknown", title: "Something went wrong", hint: "The run failed. Try again." };

/**
 * A short, fixed description of a failed run. The raw message is only matched, never shown: it
 * comes from the network or a provider and may carry text that does not belong on screen.
 */
export function describeRunError(message: string | undefined): RunErrorDescription {
  if (!message) return FALLBACK;
  if (message === INTERRUPTED_RUN_ERROR_MESSAGE) return INTERRUPTED;
  if (message === TIMEOUT_RUN_ERROR_MESSAGE) return TIMED_OUT;
  if (message === IDLE_TIMEOUT_RUN_ERROR_MESSAGE) return {
    kind: "timeout", title: "Run stopped after no activity", hint: "The bot was idle for too long. Try again.",
  };
  if (message === REMOTE_RUN_ERROR_MESSAGE) return REMOTE;
  const remoteModel = REMOTE_MODEL.get(message);
  if (remoteModel) return remoteModel;
  if (message === REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE) return {
    kind: "network", title: "External agent unreachable", hint: "Check that the agent is running and that the host can reach it over the network.",
  };
  if (message === REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE) return {
    kind: "network", title: "External agent disconnected", hint: "Try again.",
  };
  if (message === REFUSED_RUN_ERROR_MESSAGE) return REFUSED;
  if (message === SANDBOX_BUSY_RUN_ERROR_MESSAGE) return {
    kind: "unavailable", title: "This bot is busy with other work.", hint: "Try again in a moment.",
  };
  if (message === PROVIDER_RUN_ERROR_MESSAGES.botProviderUnavailable || /\bprovider_unavailable\b/.test(message)) return PROVIDER_ACCESS_LOST;
  const provider = PROVIDER.get(message);
  if (provider) return provider;
  return RULES.find((rule) => rule.test.test(message))?.description ?? FALLBACK;
}
