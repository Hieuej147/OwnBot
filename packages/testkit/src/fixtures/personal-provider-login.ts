import type { PersonalProviderExecutorCommand, PersonalProviderExecutorResult, ProviderId } from "@ownbot/contracts";

export function fakePersonalProviderLogin() {
  const flows = new Map<string, PersonalProviderExecutorResult>();
  return {
    available: async (): Promise<ProviderId[]> => ["claude"],
    models: async () => ({ models: [{ id: "example-model", name: "Example Model", efforts: [] }] }),
    usage: async () => [],
    async execute(_provider: ProviderId, command: PersonalProviderExecutorCommand): Promise<PersonalProviderExecutorResult> {
      const ref = command.home.homeRef;
      if (command.action === "start") {
        const result = { state: "connecting", challenge: { kind: "url", url: "https://example.test/authorize", acceptsCode: true } } as const;
        flows.set(ref, result);
        return result;
      }
      if (command.action === "answer" && flows.has(ref)) {
        if (command.code === "example-answer") flows.set(ref, { state: "ready" });
        else flows.set(ref, { state: "connecting" });
      }
      if (command.action === "remove") flows.delete(ref);
      return flows.get(ref) ?? { state: "failed" };
    },
  };
}
