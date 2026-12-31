import { CUSTOM_VALUE_MAX_BYTES, CustomValueSchema, HTML_PAGE_REPLY_MAX_CHARS } from "@ownbot/contracts";

export const HTML_PAGE_SANDBOX = "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox";
export const HTML_PAGE_REPLY_INTERVAL_MS = 1000;

const baseCss = `@layer ownbot-base {
  :root { background: var(--background); color: var(--foreground); font-family: system-ui, sans-serif; }
  body { margin: 0; display: flow-root; overflow-wrap: anywhere; }
  h1, h2, h3, h4, h5, h6 { line-height: 1.2; }
  a { color: var(--primary); text-underline-offset: .2em; }
  button, input, select, textarea { font: inherit; }
  button, input:not([type=checkbox], [type=radio], [type=range], [type=color], [type=file]), select, textarea {
    box-sizing: border-box; max-width: 100%; padding: .35em .65em; border: 1px solid var(--border);
    border-radius: var(--radius); background: var(--card); color: var(--card-foreground);
  }
  button, input:is([type=button], [type=submit], [type=reset]) {
    background: var(--primary); color: var(--primary-foreground); cursor: pointer;
  }
  button:disabled { opacity: .6; cursor: default; }
  :focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  table { border-collapse: collapse; }
  th, td { padding: .35em .65em; border: 1px solid var(--border); }
  th { background: var(--muted); }
}`;

export function htmlPageCsp(remoteFiles: boolean, scripts = true): string {
  const remote = remoteFiles ? " https:" : "";
  const network = remoteFiles ? "https:" : "'none'";
  return [
    "default-src 'none'", scripts ? `script-src 'unsafe-inline'${remote}` : "script-src 'none'", `style-src 'unsafe-inline'${remote}`,
    `font-src data: blob:${remote}`, `img-src data: blob:${remote}`, `media-src data: blob:${remote}`,
    `connect-src ${network}`, `form-action ${network}`, "base-uri 'none'", `frame-src ${network}`, "object-src 'none'", "worker-src 'none'", "webrtc 'block'",
  ].join("; ");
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

function customBootstrap() {
  return `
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
    const updateState = (data) => {
      state = JSON.parse(data);
      for (const listener of listeners) listener(state.data, state.value, state.editable);
    };
    const custom = {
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
          send(json);
          return true;
        } catch { return false; }
      },
    };`;
}

function bridgeBootstrap(key: string, withCustom: boolean) {
  return `
    const bridge = new MessageChannel();
    const send = bridge.port1.postMessage.bind(bridge.port1);
    const theme = document.currentScript.previousElementSibling;
    const now = performance.now.bind(performance);
    // Read the native phase even if the page changes the event object or its prototype.
    const eventPhase = Function.call.bind(Object.getOwnPropertyDescriptor(Event.prototype, 'eventPhase').get);
    let click, lastReply = -Infinity;
    window.addEventListener('click', (event) => {
      if (event.isTrusted && event.button === 0) click = event;
    }, true);
    ${withCustom ? customBootstrap() : ""}
    bridge.port1.onmessage = ({ data }) => {
      if (data?.type === 'theme') theme.textContent = data.css;
      ${withCustom ? "else if (typeof data === 'string') updateState(data);" : ""}
    };
    window.ownbot = Object.freeze({
      ${withCustom ? "...custom," : ""}
      suggestReply: (text) => {
        if (!click?.isTrusted || !eventPhase(click) || typeof text !== 'string' || !text.length ||
            text.length > ${HTML_PAGE_REPLY_MAX_CHARS} || !text.trim() || /[\\u0000\\p{Surrogate}]/u.test(text)) return false;
        const time = now();
        if (time - lastReply < ${HTML_PAGE_REPLY_INTERVAL_MS}) return false;
        lastReply = time;
        send({ type: 'suggest-reply', text });
        return true;
      },
    });
    parent.postMessage({ type: 'custom-port', key: ${JSON.stringify(key).replace(/</g, "\\u003c")} }, '*', [bridge.port2]);`;
}

function pageBootstrap(mediaKey: string | undefined, bridgeKey: string | undefined, withCustom: boolean, openLinksInTab: boolean) {
  return `
  (() => {
    ${mediaKey ? pageMediaBootstrap(mediaKey) : ""}
    ${bridgeKey ? bridgeBootstrap(bridgeKey, withCustom) : ""}
    const open = window.open.bind(window);
    // The page ends below the body's margin and the root's padding and border, which body sizes leave out.
    const report = () => {
      const body = document.body;
      const box = body.getBoundingClientRect();
      const root = getComputedStyle(document.documentElement);
      const below = parseFloat(getComputedStyle(body).marginBottom) + parseFloat(root.paddingBottom) + parseFloat(root.borderBottomWidth);
      const top = box.top + window.scrollY;
      parent.postMessage({ type: 'height', height: Math.max(top + body.scrollHeight, top + box.height) + (below || 0) }, '*');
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
      } else if (href && href.length <= 2048 && /^https?:[/][/]/i.test(href) && !/[\\s\\\\\\p{Cc}\\p{Surrogate}]/u.test(href)) {
        try {
          const url = new URL(href);
          if (!url.hostname || url.username || url.password || href.split('/')[2].includes('@')) return;
          ${openLinksInTab ? "open(url.href, '_blank', 'noopener,noreferrer');" : "parent.postMessage({ type: 'link', url: href }, '*');"}
        } catch {}
      }
    };
    window.addEventListener('click', follow, true);
    window.addEventListener('auxclick', follow, true);
  })();`;
}

function pageDocument(html: string, remoteFiles: boolean, themeCss: string, bootstrap?: string): string {
  const head = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${htmlPageCsp(remoteFiles, bootstrap !== undefined)}"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1">`;
  return `${head}<style>${baseCss}</style><style>${themeCss}</style>${bootstrap ? `<script>${bootstrap}</script>` : ""}${html.replace(/^\s*(?:<|&lt;)!doctype\s+html\s*(?:>|&gt;)/i, "")}`;
}

export function htmlPageDocument(html: string, remoteFiles: boolean, themeCss: string, mediaKey?: string, bridgeKey?: string,
  withCustom = false, openLinksInTab = false): string {
  return pageDocument(html, remoteFiles, themeCss, pageBootstrap(mediaKey, bridgeKey, withCustom, openLinksInTab));
}

export function htmlPagePreviewDocument(html: string, remoteFiles: boolean, themeCss: string): string {
  return pageDocument(html, remoteFiles, themeCss);
}
