import {
  PERSONAL_SIGN_IN_PROVIDERS,
  type PersonalProviderExecutorCommand, type PersonalProviderExecutorResult, type ProviderId,
} from "@ownbot/contracts";

const paste = { kind: "url", url: "https://example.test/authorize", acceptsCode: true } as const;
const device = { kind: "device", url: "https://example.test/device", code: "EXAM-PLE1" } as const;
const key = { kind: "key", named: false } as const;
const challenges = {
  claude: paste,
  codex: device,
  opencode: device,
  antigravity: paste,
  cursor: { kind: "url", url: "https://example.test/authorize", acceptsCode: false },
  cline: device,
  kimi: device,
  devin: paste,
  copilot: device,
  mistral: paste,
  hermes: device,
  grok: device,
  pi: { kind: "key", named: true },
  inception: key,
  deepseek: key,
  openrouter: key,
  muse: device,
} satisfies Record<Exclude<ProviderId, "acp">, NonNullable<PersonalProviderExecutorResult["challenge"]>>;

export function fakePersonalProviderLogin(installed: readonly ProviderId[] = PERSONAL_SIGN_IN_PROVIDERS) {
  const flows = new Map<string, { provider: ProviderId; result: PersonalProviderExecutorResult }>();
  return {
    available: async () => [...installed],
    models: async () => ({ models: [{ id: "example-model", name: "Example Model", efforts: [] }] }),
    usage: async () => [],
    approveInBrowser(provider: ProviderId, flowId?: string) {
      for (const [id, flow] of flows) {
        if (flow.provider !== provider || (flowId && id !== flowId)) continue;
        const challenge = flow.result.challenge;
        if (challenge?.kind === "device" || (challenge?.kind === "url" && !challenge.acceptsCode)) {
          flow.result = { state: "ready" };
        }
      }
    },
    async execute(provider: ProviderId, command: PersonalProviderExecutorCommand): Promise<PersonalProviderExecutorResult> {
      if (command.action === "remove") {
        if (command.flowId) flows.delete(command.flowId);
        return { state: "failed" };
      }
      const id = command.flowId;
      if (command.action === "start" && provider !== "acp" && installed.includes(provider)) {
        const result = { state: "connecting", challenge: challenges[provider] } as const;
        flows.set(id, { provider, result });
        return result;
      }
      const flow = flows.get(id);
      if (!flow || flow.provider !== provider) return { state: "failed" };
      const challenge = flow.result.challenge;
      if (command.action === "answer" && challenge?.kind === "url" && challenge.acceptsCode) {
        flow.result = { state: command.code === "example-answer" ? "ready" : "connecting" };
      }
      if (command.action === "save_key" && challenge?.kind === "key") {
        const expected = challenge.named ? "OPENAI_API_KEY=example-key" : "example-key";
        flow.result = { state: command.key === expected ? "ready" : "connecting" };
      }
      if (command.action === "confirm") flows.delete(id);
      return flow.result;
    },
  };
}
