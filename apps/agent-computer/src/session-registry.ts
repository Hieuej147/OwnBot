import type { SandboxAuthority } from "../../../packages/contracts/src/sandbox.ts";
import { COMPUTER_OPERATION_CAPACITY } from "../../../packages/contracts/src/computer-session-policy.ts";

export function sameSession(a: SandboxAuthority, b: SandboxAuthority): boolean {
  return a.sessionId === b.sessionId && a.userId === b.userId && a.botId === b.botId &&
    a.runId === b.runId && a.generation === b.generation && a.fence === b.fence;
}

interface AgentSession {
  authority?: SandboxAuthority;
  processSession?: number;
}

export function createSessionRegistry(cliLimit: number) {
  const agents = new Set<AgentSession>();
  const operations = new Set<object>();
  let retiring = false;
  const legacyAgent = () => [...agents].find(({ authority }) => authority && !authority.sessionId);
  return {
    get active() { return agents.size + operations.size > 0; },
    get agentsActive() { return agents.size > 0; },
    get retiring() { return retiring; },
    markDirty() { retiring = true; },
    startAgent() {
      if (retiring || agents.size >= cliLimit || legacyAgent()) return;
      const entry: AgentSession = {};
      agents.add(entry);
      return {
        authorize(authority: SandboxAuthority) {
          if (entry.authority) {
            if (!sameSession(entry.authority, authority)) return false;
          } else {
            if (!authority.sessionId && (agents.size !== 1 || operations.size)) return false;
            if (authority.sessionId && [...agents].some((other) => other !== entry && other.authority?.sessionId === authority.sessionId)) return false;
          }
          entry.authority = authority;
          return true;
        },
        setProcessSession(pid: number | undefined) { entry.processSession = pid; },
        finishProcess() {
          entry.processSession = undefined;
          return [...agents].some((other) => other.processSession !== undefined);
        },
        end() { agents.delete(entry); },
      };
    },
    startOperation(rawRead: boolean) {
      if (retiring || operations.size >= COMPUTER_OPERATION_CAPACITY || (!rawRead && legacyAgent())) return;
      const entry = {};
      operations.add(entry);
      return () => { operations.delete(entry); };
    },
    acceptsRead(authority: SandboxAuthority) {
      const legacy = legacyAgent()?.authority;
      if (legacy) return sameSession(legacy, authority);
      if (agents.size && !authority.sessionId) return false;
      const agent = [...agents].find((entry) => entry.authority?.sessionId === authority.sessionId)?.authority;
      return !agent || sameSession(agent, authority);
    },
  };
}
