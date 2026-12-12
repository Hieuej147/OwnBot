import type { ProviderStateSource, RuntimeKind } from "@ownbot/contracts";
import type { Bot } from "@ownbot/db";
import type { AgentRuntime } from "./agent-runtime.ts";

/** What picks a bot's runtime: its runtime columns. */
export type RuntimeBot = Pick<Bot, "id" | "runtimeKind" | "runtimeEndpointUrl"> & Partial<Pick<Bot, "provider" | "memberEdited" | "remoteSurfaceEpoch">>;

/**
 * Who a remote bot's provider state comes from and goes back to: the origin of
 * its endpoint URL. Another endpoint, even of the same bot, never gets it. Null without a URL.
 */
export function remoteStateSource(bot: RuntimeBot): ProviderStateSource | null {
  if (bot.runtimeEndpointUrl === null || !URL.canParse(bot.runtimeEndpointUrl)) return null;
  return { kind: "remote", origin: new URL(bot.runtimeEndpointUrl).origin };
}

/** The runtime of a bot of one kind; the bot's row has already been read for the actor. */
export type RuntimeFactory = (bot: RuntimeBot) => AgentRuntime;

/**
 * One entry per runtime kind: adding a kind to RUNTIME_KINDS fails to compile
 * until it has an entry. An entry may be absent (this server cannot run that kind): such a bot's
 * runs fail before anything is dialled.
 */
export type RuntimeRegistry = { readonly [Kind in RuntimeKind]: RuntimeFactory | undefined };

/** The bot's kind is unknown to this server (a newer row), or the server has no runtime for it. */
export class RuntimeUnavailableError extends Error {
  constructor(readonly kind: string) {
    super(`no runtime for runtime kind ${kind}`);
    this.name = "RuntimeUnavailableError";
  }
}

/** The runtime of the bot's kind; throws RuntimeUnavailableError (fail-closed) for a kind without one. */
export function runtimeFor(registry: RuntimeRegistry, bot: RuntimeBot): AgentRuntime {
  const factory = Object.hasOwn(registry, bot.runtimeKind) ? registry[bot.runtimeKind] : undefined;
  if (!factory) throw new RuntimeUnavailableError(bot.runtimeKind);
  return factory(bot);
}
