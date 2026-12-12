import { type ComputerRef, type ProcessEvent, type SandboxProvider, SandboxUnavailableError } from "@ownbot/adapter-kit";

/**
 * No sandbox (SANDBOX_PROVIDER unset or "none", the default): every call fails closed with
 * SandboxUnavailableError, nothing is contacted, and never a fallback to the host (rakazo
 * none-sandbox.ts). The worker offers no sandbox tool with it.
 */
export class NoneSandboxProvider implements SandboxProvider {
  readonly kind = "none" as const;

  private fail(): never {
    throw new SandboxUnavailableError();
  }

  async provision(): Promise<ComputerRef> {
    this.fail();
  }

  async prepare(): Promise<void> {
    this.fail();
  }

  execute(): AsyncIterable<ProcessEvent> {
    return {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<ProcessEvent>> => this.fail(),
      }),
    };
  }

  async listFiles(): Promise<never> {
    this.fail();
  }

  async readFile(): Promise<never> {
    this.fail();
  }

  async writeFile(): Promise<never> {
    this.fail();
  }

  async readFileBytes(): Promise<never> {
    this.fail();
  }

  async writeFileBytes(): Promise<never> {
    this.fail();
  }

  async stop(): Promise<void> {
    this.fail();
  }
}
