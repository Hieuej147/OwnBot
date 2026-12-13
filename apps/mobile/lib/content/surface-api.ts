import { A2uiActionResponseSchema, ThreadSurfaceBodySchema, type A2uiActionRequest } from "@ownbot/contracts";
import type { HostRequest } from "../api/host";

function pathFor(threadId: string, surfaceId: string) {
  return `/api/threads/${encodeURIComponent(threadId)}/surfaces/${encodeURIComponent(surfaceId)}`;
}

export async function readSurface(request: HostRequest, threadId: string, surfaceId: string, signal: AbortSignal) {
  const response = await request(pathFor(threadId, surfaceId), { signal });
  if (!response.ok) throw new Error("Could not load the visual.");
  const surface = ThreadSurfaceBodySchema.parse(await response.json());
  if (surface.surfaceId !== surfaceId) throw new Error("Could not load the visual.");
  return surface;
}

export async function sendSurfaceAction(request: HostRequest, threadId: string, surfaceId: string, body: A2uiActionRequest) {
  const response = await request(`${pathFor(threadId, surfaceId)}/actions`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }).catch(() => { throw new Error("Could not send the action. Try again."); });
  if (!response.ok) {
    const failure: unknown = await response.json().catch(() => null);
    const code = failure && typeof failure === "object" && "error" in failure ? failure.error : undefined;
    switch (code) {
      case "stale_surface": throw new Error("This visual changed. Open the latest version and try again.");
      case "not_found": case "thread_archived": case "bot_archived": throw new Error("This visual is no longer available.");
      case "thread_busy": throw new Error("Wait for the current turn to finish, then try again.");
      case "interrupt_pending": throw new Error("Answer the pending request, then try again.");
      case "invalid_action_values": case "invalid_body": throw new Error("Check the form values and try again.");
      case "idempotency_conflict": throw new Error("This action was already sent with different values.");
      default: throw new Error("Could not send the action. Try again.");
    }
  }
  const parsed = A2uiActionResponseSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new Error("Could not confirm the action. Try again.");
}
