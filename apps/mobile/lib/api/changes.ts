import { ChangeEventSchema, type ChangeEvent } from "@ownbot/contracts";
import type { HostRequest } from "./host";
import { readSse } from "./sse";

export const SAFETY_POLL_MS = 60_000;

export async function watchHostChanges(
  request: HostRequest,
  signal: AbortSignal,
  publish: (event?: ChangeEvent) => void,
) {
  const response = await request("/api/events", { headers: { Accept: "text/event-stream" }, signal });
  for await (const frame of readSse(response, signal)) {
    if (frame.event === "ready") publish();
    if (frame.event !== "changed") continue;
    let value: unknown;
    try { value = JSON.parse(frame.data); } catch { continue; }
    const change = ChangeEventSchema.safeParse(value);
    if (change.success) publish(change.data);
  }
}
