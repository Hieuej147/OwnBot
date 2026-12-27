import { EventType, type BaseEvent } from "@ag-ui/core";
import { histogram, LATENCY_SECONDS_BUCKETS, type RunLease } from "@ownbot/contracts";
import { readRunLeaseTiming } from "@ownbot/db";

const leaseToReady = histogram("ownbot_run_lease_to_computer_ready_seconds", LATENCY_SECONDS_BUCKETS);
const readyToFrame = histogram("ownbot_run_computer_ready_to_first_visible_frame_seconds", LATENCY_SECONDS_BUCKETS);
const leaseToFrame = histogram("ownbot_run_lease_to_first_visible_frame_seconds", LATENCY_SECONDS_BUCKETS);
const firstResponse = histogram("ownbot_run_admit_to_first_visible_frame_seconds", LATENCY_SECONDS_BUCKETS);
const total = histogram("ownbot_run_admit_to_end_seconds", LATENCY_SECONDS_BUCKETS);

export function isVisibleRunFrame(frame: BaseEvent): boolean {
  if (frame.type === EventType.TOOL_CALL_START) return true;
  return (frame.type === EventType.TEXT_MESSAGE_CONTENT || frame.type === EventType.REASONING_MESSAGE_CONTENT) &&
    Boolean((frame as { delta?: string }).delta);
}

export function measureRun(lease?: RunLease) {
  const timing = lease && readRunLeaseTiming(lease);
  let ready: number | undefined;
  let visible = false;
  return {
    computerReady() {
      if (!timing || ready !== undefined) return;
      ready = performance.now();
      leaseToReady.observe((ready - timing.leased) / 1000);
    },
    frame(frame: BaseEvent) {
      if (!timing || visible || !isVisibleRunFrame(frame)) return;
      visible = true;
      const now = performance.now();
      if (ready !== undefined) readyToFrame.observe((now - ready) / 1000);
      leaseToFrame.observe((now - timing.leased) / 1000);
      firstResponse.observe(Math.max(0, Date.now() - timing.admitted) / 1000);
    },
    end() {
      if (timing) total.observe(Math.max(0, Date.now() - timing.admitted) / 1000);
    },
  };
}

export function renderRunMetrics(): string {
  return leaseToReady.render() + readyToFrame.render() + leaseToFrame.render() + firstResponse.render() + total.render();
}
