// Use the same owner scope and PVC builders as the runtime provider.
import { readFileSync } from "node:fs";
import { computerOwnerKey } from "../../packages/contracts/src/sandbox-supervisor.node.ts";
import { BOT, GENERATION, computerName, homeClaim, persistentClaim } from "../../packages/adapters/src/kubernetes-resources.ts";

const { options, computers } = JSON.parse(readFileSync(0, "utf8"));
const claims = computers.map(({ userId, botId, generation, kind, provider }) => {
  const ownerKey = computerOwnerKey(options.deployment, userId, botId);
  const name = computerName(options.deployment, ownerKey, botId);
  const plan = kind === "relay-home"
    ? homeClaim(options, name, { agentProvider: provider, modelGateway: true }, userId)
    : { kind, name: kind === "desktop" ? name + "-desktop" : name, scope: ownerKey };
  const claim = persistentClaim(options, plan);
  Object.assign(claim.metadata.labels, { [BOT]: botId, [GENERATION]: String(generation) });
  return claim;
});
process.stdout.write(JSON.stringify(claims));
