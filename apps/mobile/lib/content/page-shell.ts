import { HTML_PAGE_SANDBOX, htmlPageCsp, htmlPageDocument, htmlPagePreviewDocument } from "@ownbot/client-core";
import { HTML_PAGE_MAX_HEIGHT, HTML_PAGE_MIN_HEIGHT, HtmlPageMessageSchema } from "@ownbot/contracts";
import { z } from "zod";

/** A bot file that a page shows, by artifact ID. */
export type PageMedia = Record<string, { type: string; base64: string }>;

const inScript = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

/**
 * The document of the web view. It holds the bot's page in a sandboxed frame, as the web client does:
 * the page has no origin, cannot navigate away and cannot open a connection. `token` marks messages
 * that passed through this document, because the app's message object is also visible to the frame.
 */
export function pageShell({ html, remoteFiles, scheme, themeCss, media, withCustom, keys }: {
  html: string; remoteFiles: boolean; scheme: "light" | "dark"; themeCss: string; media: PageMedia | undefined; withCustom: boolean;
  keys: { token: string; media: string; bridge: string };
}): string {
  const page = htmlPageDocument(html, remoteFiles, themeCss, media && keys.media, keys.bridge, withCustom);
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${htmlPageCsp(remoteFiles)}">
<meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>:root{color-scheme:${scheme}}html,body{height:100%;margin:0;overflow:hidden;background:transparent}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><script>
(() => {
  const token = ${inScript(keys.token)};
  const tell = (message) => window.ReactNativeWebView.postMessage(JSON.stringify({ token, message }));
  const media = ${inScript(media ?? {})};
  const files = () => Object.fromEntries(Object.entries(media).map(([id, { type, base64 }]) =>
    [id, new Blob([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], { type })]));
  let port, waiting = [];
  window.ownbotHost = (message) => port ? port.postMessage(message) : waiting.push(message);
  const frame = document.createElement("iframe");
  frame.title = "Page content";
  frame.setAttribute("sandbox", ${inScript(HTML_PAGE_SANDBOX)});
  frame.referrerPolicy = "no-referrer";
  let mediaSent = false;
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== frame.contentWindow || event.origin !== "null" || !data || typeof data !== "object") return;
    if (data.type === "page-media" && !mediaSent && data.key === ${inScript(keys.media)} && event.ports.length === 1) {
      mediaSent = true;
      event.ports[0].postMessage(files());
    } else if (data.type === "custom-port" && !port && data.key === ${inScript(keys.bridge)} && event.ports.length === 1) {
      port = event.ports[0];
      port.onmessage = ({ data: value }) => {
        if (typeof value === "string") tell({ type: "value", json: value });
        else if (value?.type === "suggest-reply") tell({ type: "suggest-reply", text: value.text });
      };
      waiting.forEach((message) => port.postMessage(message));
      waiting = [];
    } else if (data.type === "height") tell({ type: "height", height: data.height });
    else if (data.type === "link") tell({ type: "link", url: data.url });
  });
  frame.srcdoc = ${inScript(page)};
  document.body.append(frame);
})();
</script></body></html>`;
}

const envelope = z.object({ token: z.string(), message: z.unknown() }).strict();
const valueMessage = z.object({ type: z.literal("value"), json: z.string() }).strict();

/** One message from the shell; undefined for anything the frame made up itself. */
export function readShellMessage(raw: string, token: string) {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return undefined; }
  const parsed = envelope.safeParse(value);
  if (!parsed.success || parsed.data.token !== token) return undefined;
  const custom = valueMessage.safeParse(parsed.data.message);
  if (custom.success) return custom.data;
  const message = HtmlPageMessageSchema.safeParse(parsed.data.message).data;
  return message?.type === "height"
    ? { type: message.type, height: Math.max(HTML_PAGE_MIN_HEIGHT, Math.min(HTML_PAGE_MAX_HEIGHT, Math.ceil(message.height))) } : message;
}

/** Script for the shell that hands a message to the page. */
export function tellPage(message: unknown) {
  return `window.ownbotHost?.(${inScript(message)});true;`;
}

/** A trusted shell with a static iframe. It has no message bridge and allows no iframe scripts. */
export const previewShell = {
  baseUrl: "about:blank",
  html: '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>html,body,iframe{width:100%;height:100%;margin:0;border:0;overflow:hidden}</style>' +
    '<iframe sandbox="" referrerpolicy="no-referrer" tabindex="-1" title="Page preview"></iframe>',
};

export function drawPagePreview(html: string, remoteFiles: boolean, theme: string) {
  return `document.querySelector("iframe").srcdoc = ${inScript(htmlPagePreviewDocument(html, remoteFiles, theme))};true;`;
}
