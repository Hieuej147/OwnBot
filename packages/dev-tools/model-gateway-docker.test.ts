import { expect, test } from "vitest";
import { DEV_GATEWAY_IMAGE, devGatewayAccountsDir, devGatewayDockerArgs, devGatewaySocket, ownerHomeVolumes } from "./model-gateway-docker.ts";

test("the development gateway uses the supervisor's owner home names", () => {
  expect(ownerHomeVolumes("dev")).toEqual(Object.fromEntries(["claude", "codex", "kimi", "mistral", "copilot", "antigravity", "opencode", "pi", "inception", "deepseek", "openrouter"].map((provider) =>
    [provider, `ownbot-dev-provider-home-${provider}`])));
});

test("the development gateway mounts only the given homes and passes secrets by name", () => {
  const repo = "/work/ownbot";
  const args = devGatewayDockerArgs({
    repo, socketPath: devGatewaySocket(repo), uid: 1000, gid: 1000, accountsDir: devGatewayAccountsDir(repo),
    homes: { codex: "ownbot-dev-provider-home-codex", kimi: "ownbot-dev-provider-home-kimi", mistral: "ownbot-dev-provider-home-mistral",
      copilot: "ownbot-dev-provider-home-copilot", antigravity: "ownbot-dev-provider-home-antigravity" },
  });
  const pairs = (flag: string) => args.flatMap((value, index) => args[index - 1] === flag ? [value] : []);
  expect(pairs("--volume")).toEqual([
    "/work/ownbot:/work/ownbot:ro", "/work/ownbot/.dev/model-gateway:/run/ownbot-model", "ownbot-dev-provider-home-codex:/credentials/codex",
    "ownbot-dev-provider-home-kimi:/credentials/kimi", "ownbot-dev-provider-home-mistral:/credentials/mistral:ro",
    "ownbot-dev-provider-home-copilot:/credentials/copilot:ro", "ownbot-dev-provider-home-antigravity:/credentials/antigravity:ro",
    "/work/ownbot/.dev/model-gateway-accounts:/credentials/accounts",
  ]);
  expect(pairs("--env")).toEqual(expect.arrayContaining(["MODEL_GATEWAY_KEY", "MODEL_GATEWAY_ACCOUNT_STORE_KEY", "MODEL_GATEWAY_CLAUDE_SETUP_TOKEN"]));
  expect(pairs("--env").filter((value) => value.includes("="))).toEqual(["DB_POOL_MAX=4", "MODEL_GATEWAY_SOCKET=/run/ownbot-model/gateway.sock", "MODEL_GATEWAY_ACCOUNT_STORE_DIR=/credentials/accounts", "NODE_OPTIONS=--experimental-transform-types"]);
  expect(args).toEqual(expect.arrayContaining(["--read-only", "--cap-drop", "ALL", "--user", "1000:1000"]));
  expect(args.slice(-3)).toEqual([DEV_GATEWAY_IMAGE, "node", "apps/model-gateway/src/main.ts"]);
});
