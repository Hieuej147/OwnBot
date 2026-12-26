import { metric } from "@ownbot/contracts";

let activeStreams = 0;

export function trackSseConnection(): () => void {
  activeStreams += 1;
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    activeStreams -= 1;
  };
}

export function renderSseMetrics(): string {
  return metric("ownbot_sse_connections", "gauge", activeStreams);
}
