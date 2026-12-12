import { HTML_PAGE_MAX_HEIGHT, HTML_PAGE_MIN_HEIGHT, HtmlPageMessageSchema } from "@ownbot/contracts";

export function readHtmlPageMessage(event: MessageEvent, source: Window | null) {
  if (!source || event.source !== source || event.origin !== "null" || event.data?.type === "suggest-reply") return;
  const parsed = HtmlPageMessageSchema.safeParse(event.data);
  if (!parsed.success) return;
  const message = parsed.data;
  if (message.type === "suggest-reply") return;
  return message.type === "link" ? message : {
    type: message.type, height: Math.max(HTML_PAGE_MIN_HEIGHT, Math.min(HTML_PAGE_MAX_HEIGHT, Math.ceil(message.height))),
  };
}
