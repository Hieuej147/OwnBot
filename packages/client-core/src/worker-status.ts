import type { WorkerStatusSchema } from "@ownbot/contracts";

/** The notice shown before a queued reply produces output. */
export function workerWaitingNotice(status?: Pick<ReturnType<typeof WorkerStatusSchema.parse>, "ready" | "queued" | "draining">): string | undefined {
  const draining = status?.queued ? status.draining : undefined;
  if (draining === "update") return "OwnBot is about to update. Your message runs right after.";
  if (draining === "backup") return "OwnBot is making a backup. Your message runs right after.";
  if (status?.ready === false) return "Waiting for a worker… Your message runs as soon as one is online.";
}
