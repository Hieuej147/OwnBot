import type { BackgroundJob, BackgroundJobName, JobReceipt, QueuedJob } from "@ownbot/contracts";
export { BackgroundJobSchema, JobReceiptSchema, QueuedJobSchema, backgroundJobKey } from "@ownbot/contracts";
export type { BackgroundJob, BackgroundJobName, JobReceipt, QueuedJob } from "@ownbot/contracts";

export interface JobPublisher {
  enqueue(input: QueuedJob, options: { availableAt: Date; maxAttempts: number; ifMissing?: boolean }): Promise<void>;
  cancel(receipt: JobReceipt): Promise<void>;
  close(): Promise<void>;
}

export type BackgroundJobHandlers = {
  [Name in BackgroundJobName]: (payload: Extract<BackgroundJob, { name: Name }>["payload"], receipt: JobReceipt) => Promise<void>;
};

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
