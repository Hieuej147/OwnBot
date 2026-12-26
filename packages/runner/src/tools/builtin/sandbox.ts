import { COMPUTER_COMMAND_GUIDANCE } from "../../sandbox/command-guidance.ts";
import { SandboxRequestError, SandboxUnavailableError } from "@ownbot/adapter-kit";
import {
  CommandJobArgsSchema,
  ListFilesArgsSchema,
  ReadFileArgsSchema,
  RunCommandArgsSchema,
  SANDBOX_READ_MAX_BYTES,
  SANDBOX_TIMEOUT_DEFAULT_MS,
  WriteFileArgsSchema,
} from "@ownbot/contracts";
import { type ComputerSession, SandboxBusyError, type SandboxLifecycle } from "../../sandbox/lifecycle.ts";
import { defineTool } from "../define-tool.ts";
import { type RegisteredTool, type ToolCallContext, ToolCallError } from "../types.ts";

/** How long a file call may hold the computer. */
const FILE_TTL_MS = 60_000;
/** A command's authority outlives its timeout by this much (the computer kills it at either). */
const COMMAND_GRACE_MS = 15_000;

/**
 * Runs `operation` on the bot's computer. A refusal of the computer (path refused, not found,
 * binary...) is a result the model can act on: `{ error: code }`. Busy and unavailable fail the
 * call with a fixed text; nothing of the system's own messages reaches the model.
 */
async function onComputer<T>(
  lifecycle: SandboxLifecycle,
  context: ToolCallContext,
  ttlMs: number,
  permit: Parameters<SandboxLifecycle["run"]>[1],
  operation: (session: ComputerSession) => Promise<T>,
  profile?: "tool",
): Promise<T | { error: string }> {
  try {
    return await lifecycle.run({ userId: context.userId, botId: context.botId, threadId: context.threadId, runId: context.runId, signal: context.signal, ttlMs, profile, reuseAgent: true }, permit, operation);
  } catch (error) {
    if (error instanceof SandboxRequestError) return { error: error.code };
    if (error instanceof SandboxBusyError) throw new ToolCallError("failed", "the sandbox is busy with another operation of this bot; try again later");
    if (error instanceof SandboxUnavailableError) throw new ToolCallError("failed", error.message);
    throw error;
  }
}

/**
 * The sandbox tools on the bot's own computer: run_command and
 * write_file change it (intent write: ask by default, recorded in the effect ledger, never run
 * twice); list_files and read_file only look (intent read: allowed by default). Inputs are strict;
 * the user, bot, run, computer and token come from the server, never from the model. Offered only
 * when SANDBOX_PROVIDER is not "none".
 */
export function createSandboxTools(lifecycle: SandboxLifecycle): RegisteredTool[] {
  return [
    defineTool({
      surfaces: ["chat", "task", "routine", "group"],
      area: "files",
      name: "run_command",
      description:
        "Run a Bash command in this bot's /workspace or a relative directory. Foreground output streams live. Set background to true to get a job ID immediately and check it later. Files persist between calls.",
      guidance: [COMPUTER_COMMAND_GUIDANCE],
      inputSchema: RunCommandArgsSchema,
      intent: "write",
      // The command itself is in the arguments the approval is about (their fingerprint).
      describe: () => ({}),
      commandLine: (args) => args.command,
      // Which computer it is expected to run on, recorded with each decision but not approved: an
      // approval outlives an idle computer's removal.
      observedTarget: async (context) => ({ computerGeneration: String(await lifecycle.expectedGeneration({ userId: context.userId, botId: context.botId })) }),
      async execute(args, permit, context) {
        context.redeem(permit);
        const timeoutMs = args.timeoutMs ?? SANDBOX_TIMEOUT_DEFAULT_MS;
        const command = { command: args.command, ...(args.cwd !== undefined ? { cwd: args.cwd } : {}), timeoutMs };
        if (args.background) {
          return onComputer(lifecycle, context, FILE_TTL_MS, permit, async ({ computer, provider, context: sandbox, markWorkspacePending }) => {
            if (!provider.startCommandJob) throw new SandboxUnavailableError();
            await markWorkspacePending();
            return provider.startCommandJob(computer, command, permit, sandbox);
          }, "tool");
        }
        return onComputer(lifecycle, context, timeoutMs + COMMAND_GRACE_MS, permit, async ({ computer, provider, context: sandbox, markDirty, markWorkspacePending }) => {
          await markWorkspacePending();
          const activity = await context.reportCommand?.({ secrets: [] });
          let stdout = "";
          let stderr = "";
          let exit: { code: number | null; timedOut: boolean; truncated: boolean; clean: boolean } | undefined;
          try {
            for await (const event of provider.execute(computer, command, permit, sandbox)) {
              if (event.type === "exit") exit = event;
              else {
                if (event.type === "stdout") stdout += event.data;
                else stderr += event.data;
                await activity?.output(event.type, event.data);
              }
            }
          } catch (error) {
            await activity?.finish({ status: context.signal.aborted ? "cancelled" : "failed", exitCode: null });
            throw error;
          }
          if (!exit) throw new SandboxUnavailableError();
          if (!exit.clean) markDirty();
          const shown = await activity?.finish({ status: exit.timedOut ? "failed" : exit.code === 0 ? "completed" : "failed", exitCode: exit.code });
          return { exitCode: exit.code, timedOut: exit.timedOut, truncated: exit.truncated || shown?.truncated === true, stdout, stderr };
        }, "tool");
      },
    }),
    ...(["status", "cancel"] as const).map((action) => defineTool({
      surfaces: ["chat", "task", "routine", "group"],
      area: "files",
      name: action === "status" ? "command_job_status" : "cancel_command_job",
      description: action === "status"
        ? "Get a managed shell job's state, exit code and bounded output from its current computer generation."
        : "Cancel a managed shell job and clean up the processes it started.",
      inputSchema: CommandJobArgsSchema,
      intent: action === "status" ? "read" : "write",
      describe: (args) => ({ jobId: args.jobId, computerGeneration: args.jobId.split(".")[0]! }),
      async execute(args, permit, context) {
        context.redeem(permit);
        try {
          return await lifecycle.commandJob({
            userId: context.userId, botId: context.botId, threadId: context.threadId, runId: context.runId,
            signal: context.signal, ttlMs: FILE_TTL_MS,
          }, permit, action, args.jobId);
        } catch (error) {
          if (error instanceof SandboxRequestError) return { error: error.code };
          if (error instanceof SandboxBusyError) return { error: "busy" };
          if (error instanceof SandboxUnavailableError) throw new ToolCallError("failed", error.message);
          throw error;
        }
      },
    })),
    defineTool({
      surfaces: ["chat", "task", "routine", "group"],
      area: "files",
      name: "write_file",
      description: "Write a UTF-8 text file in this bot's sandbox workspace (a relative path; its directory must exist). Replaces the file unless append is true. At most 24 KiB.",
      inputSchema: WriteFileArgsSchema,
      intent: "write",
      describe: (args) => ({ path: args.path }),
      async execute(args, permit, context) {
        context.redeem(permit);
        return onComputer(lifecycle, context, FILE_TTL_MS, permit, async ({ computer, provider, context: sandbox, markWorkspacePending }) => {
          await markWorkspacePending();
          return provider.writeFile(computer, { path: args.path, content: args.content, append: args.append ?? false }, permit, sandbox);
        });
      },
    }),
    defineTool({
      surfaces: ["chat", "task", "routine", "group"],
      area: "files",
      name: "list_files",
      description: "List files and directories in this bot's sandbox workspace (recursively, at most 500 entries). Symlinks are listed as other and never followed.",
      inputSchema: ListFilesArgsSchema,
      intent: "read",
      describe: (args) => ({ path: args.path ?? "." }),
      async execute(args, permit, context) {
        context.redeem(permit);
        return onComputer(lifecycle, context, FILE_TTL_MS, permit, ({ computer, provider, context: sandbox }) =>
          provider.listFiles(computer, args.path ?? ".", permit, sandbox),
        );
      },
    }),
    defineTool({
      surfaces: ["chat", "task", "routine", "group"],
      area: "files",
      name: "read_file",
      description: "Read a UTF-8 text file from this bot's sandbox workspace (a relative path), at most 64 KiB.",
      inputSchema: ReadFileArgsSchema,
      intent: "read",
      describe: (args) => ({ path: args.path }),
      async execute(args, permit, context) {
        context.redeem(permit);
        return onComputer(lifecycle, context, FILE_TTL_MS, permit, ({ computer, provider, context: sandbox }) =>
          provider.readFile(computer, args.path, { maxBytes: args.maxBytes ?? SANDBOX_READ_MAX_BYTES }, permit, sandbox),
        );
      },
    }),
  ];
}
