import { EventType, type BaseEvent } from "@ag-ui/client";
import { A2UI_ACTIVITY, A2UI_DISPLAY_ACTIVITY, A2UI_PREVIEW_ACTIVITY, AttachmentsSchema,
  MESSAGE_ATTACHMENTS_EVENT, readA2uiActivity, readRichUiPreview } from "@ownbot/contracts";

export const ATTACHMENTS_ACTIVITY = "ownbot.attachments";
export const ATTACHMENTS_PART_NAME = `agui-activity/${ATTACHMENTS_ACTIVITY}`;

export function createContentEventNormalizer() {
  let runId: unknown;
  return (event: BaseEvent): BaseEvent | undefined => {
    const frame = event as BaseEvent & Parameters<typeof readRichUiPreview>[0] & { runId?: unknown; name?: unknown; value?: unknown };
    if (event.type === EventType.RUN_STARTED) runId = frame.runId;
    if (frame.activityType === A2UI_PREVIEW_ACTIVITY) {
      const preview = readRichUiPreview(frame);
      if (!preview || preview.runId !== runId) return;
      const { patch: _patch, ...snapshot } = frame;
      return { ...snapshot, type: EventType.ACTIVITY_SNAPSHOT, activityType: A2UI_DISPLAY_ACTIVITY, replace: true, content: preview } as BaseEvent;
    }
    if (event.type === EventType.ACTIVITY_SNAPSHOT && frame.activityType === A2UI_ACTIVITY) {
      if (!readA2uiActivity(frame)) return;
      return { ...frame, activityType: A2UI_DISPLAY_ACTIVITY } as BaseEvent;
    }
    if (event.type === EventType.CUSTOM && frame.name === MESSAGE_ATTACHMENTS_EVENT && typeof frame.messageId === "string") {
      const attachments = AttachmentsSchema.safeParse(frame.value);
      if (!attachments.success) return;
      return { type: EventType.ACTIVITY_SNAPSHOT, messageId: `attachments-${frame.messageId}`, replace: true,
        activityType: ATTACHMENTS_ACTIVITY, content: { messageId: frame.messageId, attachments: attachments.data } } as BaseEvent;
    }
    return event;
  };
}
