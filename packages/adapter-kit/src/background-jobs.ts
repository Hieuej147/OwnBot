import type { BackgroundJob, BackgroundJobName, JobReceipt, QueuedJob } from "@ownbot/contracts";
export { BackgroundJobSchema, JobReceiptSchema, QueuedJobSchema, backgroundJobKey } from "@ownbot/contracts";
export type { BackgroundJob, BackgroundJobName, JobReceipt, QueuedJob } from "@ownbot/contracts";

/** Parameterized SQL on the transaction that owns the outbox acknowledgement. */
export type JobTransaction = (
  strings: TemplateStringsArray, ...parameters: unknown[]
) => Promise<readonly Record<string, unknown>[]>;

export interface JobPublisher {
  enqueue(input: QueuedJob, options: { availableAt: Date; maxAttempts: number; ifMissing?: boolean }, transaction?: JobTransaction): Promise<void>;
  cancel(receipt: JobReceipt, transaction?: JobTransaction): Promise<void>;
  close(): Promise<void>;
}

type JobHandlers = {
  [Name in BackgroundJobName]: (payload: Extract<BackgroundJob, { name: Name }>["payload"], receipt: JobReceipt) => Promise<void>;
};
type OptionalJob = "push.send" | "push.receipt";
export type BackgroundJobHandlers = Omit<JobHandlers, OptionalJob> & Partial<Pick<JobHandlers, OptionalJob>>;

export interface JobWorkerHost {
  start(handlers: BackgroundJobHandlers): Promise<void>;
  stop(): Promise<void>;
  /** Resolves on graceful stop and rejects when the underlying worker dies. */
  readonly completion: Promise<void>;
}

export interface ReconciliationLeadership {
  tryAcquire(): Promise<boolean>;
  release(): Promise<void>;
}
