import type { InternalRuntime } from "@ownbot/runner/executor/internal-runtime.ts";

export interface EchoRuntimeOptions {
  chunkSize?: number;
  prefix?: string;
}

export function createEchoRuntime(options: EchoRuntimeOptions = {}): InternalRuntime {
  const chunkSize = options.chunkSize ?? 8;
  const prefix = options.prefix ?? "Echo: ";

  return {
    async run(input, events) {
      const { threadId, runId } = input;
      await events({ type: "run.started", payload: { threadId, runId } });

      const lastUser = [...input.messages].reverse().find((m) => m.role === "user");
      const reply = `${prefix}${lastUser?.text ?? "(no user message)"}`;
      const messageId = crypto.randomUUID();

      await events({
        type: "thread.message.created",
        payload: { threadId, runId, messageId, role: "assistant" },
      });

      for (let index = 0; index < reply.length; index += chunkSize) {
        await events({
          type: "thread.progress",
          payload: {
            threadId,
            runId,
            messageId,
            delta: reply.slice(index, index + chunkSize),
          },
        });
      }

      await events({ type: "run.completed", payload: { threadId, runId } });
    },
  };
}
