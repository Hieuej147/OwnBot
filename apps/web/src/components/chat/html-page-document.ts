import { CUSTOM_VALUE_MAX_BYTES, CustomValueSchema, HTML_PAGE_MAX_HEIGHT, HTML_PAGE_MIN_HEIGHT, HtmlPageMessageSchema } from "@ownbot/contracts";

export const HTML_PAGE_SANDBOX = "allow-scripts";

export function htmlPageCsp(remoteFiles: boolean): string {
  const remote = remoteFiles ? " https:" : "";
  return [
    "default-src 'none'", `script-src 'unsafe-inline'${remote}`, `style-src 'unsafe-inline'${remote}`,
    `font-src data: blob:${remote}`, `img-src data: blob:${remote}`, `media-src data: blob:${remote}`,
    "connect-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-src 'none'", "object-src 'none'", "worker-src 'none'", "webrtc 'block'",
  ].join("; ");
}

export function readHtmlPageMessage(event: MessageEvent, source: Window | null) {
  if (!source || event.source !== source || event.origin !== "null") return;
  const parsed = HtmlPageMessageSchema.safeParse(event.data);
  if (!parsed.success) return;
  const message = parsed.data;
  return message.type === "link" ? message : {
    type: message.type, height: Math.max(HTML_PAGE_MIN_HEIGHT, Math.min(HTML_PAGE_MAX_HEIGHT, Math.ceil(message.height))),
  };
}

function pageMediaBootstrap(key: string) {
  return `
    // Blob URLs belong to the opaque document that creates them.
    const addMedia = (files) => {
      const urls = new Map();
      const reload = new Set();
      const bind = (element, attribute) => {
        const source = element.getAttribute(attribute)?.toLowerCase();
        if (!source?.startsWith('artifact:')) return;
        const id = source.slice('artifact:'.length);
        if (!Object.hasOwn(files, id) || !(files[id] instanceof Blob)) return;
        if (!urls.has(id)) urls.set(id, URL.createObjectURL(files[id]));
        element.setAttribute(attribute, urls.get(id));
        if (element instanceof HTMLSourceElement && element.parentElement instanceof HTMLMediaElement) reload.add(element.parentElement);
      };
      document.querySelectorAll('img[src], video[src], audio[src], source[src]').forEach((element) => bind(element, 'src'));
      document.querySelectorAll('video[poster]').forEach((element) => bind(element, 'poster'));
      reload.forEach((element) => element.load());
    };
    // The port belongs to this document even if the iframe navigates before the files arrive.
    const channel = new MessageChannel();
    channel.port1.onmessage = ({ data }) => {
      channel.port1.close();
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => addMedia(data), { once: true });
      else addMedia(data);
    };
    parent.postMessage({ type: 'page-media', key: ${JSON.stringify(key).replace(/</g, "\\u003c")} }, '*', [channel.port2]);`;
}

export function readCustomPageValue(message: unknown) {
  if (typeof message !== "string" || message.length > CUSTOM_VALUE_MAX_BYTES ||
    new TextEncoder().encode(message).length > CUSTOM_VALUE_MAX_BYTES) return;
  try {
    const value = CustomValueSchema.safeParse(JSON.parse(message));
    if (value.success) return value.data;
  } catch {
    return;
  }
}

function customBootstrap(key: string) {
  return `
    const customChannel = new MessageChannel();
    const port = customChannel.port1;
    let state = {};
    const listeners = new Set();
    const valid = (value, depth = 0) => {
      if (value === null || typeof value === 'boolean') return true;
      if (typeof value === 'number') return Number.isFinite(value);
      if (typeof value === 'string') return !/[\\u0000\\p{Surrogate}]/u.test(value);
      if (!value || typeof value !== 'object' || depth >= 12) return false;
      if (Array.isArray(value)) return Array.from(value).every((entry) => valid(entry, depth + 1));
      const prototype = Object.getPrototypeOf(value);
      return (prototype === Object.prototype || prototype === null) && Object.entries(value).every(([key, entry]) =>
        !['__proto__', 'constructor', 'prototype'].includes(key) && valid(key) && valid(entry, depth + 1));
    };
    port.onmessage = ({ data }) => {
      state = JSON.parse(data);
      for (const listener of listeners) listener(state.data, state.value, state.editable);
    };
    window.ownbot = Object.freeze({
      getData: () => state.data,
      getValue: () => state.value,
      onChange: (listener) => {
        listeners.add(listener);
        if (state.editable !== undefined) listener(state.data, state.value, state.editable);
        return () => listeners.delete(listener);
      },
      setValue: (value) => {
        if (!state.editable) return false;
        try {
          if (!valid(value)) return false;
          const json = JSON.stringify(value);
          if (new TextEncoder().encode(json).length > ${CUSTOM_VALUE_MAX_BYTES}) return false;
          port.postMessage(json);
          return true;
        } catch { return false; }
      },
    });
    parent.postMessage({ type: 'custom-port', key: ${JSON.stringify(key).replace(/</g, "\\u003c")} }, '*', [customChannel.port2]);`;
}

function pageBootstrap(mediaKey: string | undefined, bridgeKey: string | undefined) {
  return `
  (() => {
    ${mediaKey ? pageMediaBootstrap(mediaKey) : ""}
    ${bridgeKey ? customBootstrap(bridgeKey) : ""}
    const report = () => {
      const body = document.body;
      parent.postMessage({ type: 'height', height: Math.max(body.scrollHeight, body.getBoundingClientRect().height) }, '*');
    };
    document.addEventListener('DOMContentLoaded', () => {
      new ResizeObserver(report).observe(document.body);
      report();
    });
    const follow = (event) => {
      const anchor = event.composedPath().find((node) => node instanceof Element && node.matches('a[href], area[href], svg a'));
      if (!anchor) return;
      event.preventDefault();
      if (!event.isTrusted || (event.button !== 0 && event.button !== 1)) return;
      const href = anchor.getAttribute('href') || anchor.getAttribute('xlink:href');
      if (href && href.startsWith('#')) {
        document.getElementById(href.slice(1))?.scrollIntoView();
      } else if (href && /^https?:[/][/]/i.test(href)) {
        parent.postMessage({ type: 'link', url: href }, '*');
      }
    };
    window.addEventListener('click', follow, true);
    window.addEventListener('auxclick', follow, true);
  })();`;
}

export function htmlPageDocument(html: string, remoteFiles: boolean, themeCss: string, mediaKey?: string, bridgeKey?: string): string {
  const head = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${htmlPageCsp(remoteFiles)}"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1">`;
  return `${head}<style>${themeCss}body{margin:0;display:flow-root;overflow-wrap:anywhere}</style><script>${pageBootstrap(mediaKey, bridgeKey)}</script>${html.replace(/^\s*(?:<|&lt;)!doctype\s+html\s*(?:>|&gt;)/i, "")}`;
}
