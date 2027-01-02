import { BOT_NAME_MAX_LENGTH, type RemoteAgentIdentity } from "@ownbot/contracts";

/**
 * The name and description a new external agent bot is created with: what the agent reported
 * in its connection test, or a name from the endpoint host when it reported none.
 */
export function remoteAgentProfile(endpointUrl: string, identity: RemoteAgentIdentity | undefined) {
  const address = endpointUrl.trim();
  const host = URL.canParse(address) ? new URL(address).hostname : "";
  const fallback = host ? `Agent at ${host}`.slice(0, BOT_NAME_MAX_LENGTH) : "External agent";
  return { name: identity?.name ?? fallback, description: identity?.description ?? "", reported: identity?.name !== undefined };
}
