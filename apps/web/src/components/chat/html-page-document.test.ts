import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { expect, test, vi } from "vitest";
import { HTML_PAGE_SANDBOX, htmlPageCsp, htmlPageDocument, htmlPagePreviewDocument, readCustomPageValue } from "@ownbot/client-core";
import { readHtmlPageMessage } from "./html-page-document";

const viewer = readFileSync(new URL("../../../public/html-page-viewer.html", import.meta.url), "utf8");

test.each([true, false])("places CSP before scripts in the bot page with remote files = %s", (remote) => {
  const policy = htmlPageCsp(remote);
  expect(HTML_PAGE_SANDBOX).toBe("allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox");
  for (const directive of ["default-src", "base-uri", "object-src", "worker-src"]) {
    expect(policy.split("; ")).toContain(`${directive} 'none'`);
  }
  for (const directive of ["connect-src", "form-action", "frame-src"]) {
    expect(policy.split("; ")).toContain(`${directive} ${remote ? "https:" : "'none'"}`);
  }
  const source = "<!doctype html><script>document.body.dataset.rendered = 'yes';</script>";
  const page = htmlPageDocument(source, remote, ":root{color-scheme:dark}");
  expect(policy.split("; ")).toContain("webrtc 'block'");
  for (const directive of ["img-src", "font-src", "media-src"]) expect(policy).toContain(`${directive} data: blob:`);
  const head = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">`;
  expect(page.startsWith(head)).toBe(true);
  expect(page).toContain("document.body.dataset.rendered");
  expect(page).toContain(":root{color-scheme:dark}");
  for (const directive of ["script-src", "style-src", "font-src", "img-src", "media-src"]) {
    const sourceList = policy.split("; ").find((entry) => entry.startsWith(directive));
    expect(sourceList?.includes("https:")).toBe(remote);
    expect(sourceList).not.toContain("http:");
  }
});

test("the HTTP viewer bounds inherited CSP and keeps bot HTML in an isolated child", () => {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${htmlPageCsp(true)}">`;
  expect(viewer).toContain(meta);
  expect(viewer.indexOf(meta)).toBeLessThan(viewer.indexOf("<script>"));
  expect(viewer).toContain('event.source === parent && event.origin === location.origin');
  expect(viewer).toContain(`page.setAttribute("sandbox", "${HTML_PAGE_SANDBOX}")`);
  expect(viewer).toContain('page.referrerPolicy = "no-referrer"');
  expect(viewer).toContain("page.srcdoc = data.html");
  expect(viewer).toContain("data.key === media.key && event.ports.length === 1");
  expect(viewer).toContain("event.ports[0].postMessage(media.files)");
});

test.each([false, true])("the viewer uses a scriptless sandbox for previews with remote files = %s", (remote) => {
  const origin = "https://ownbot.example.test";
  const parent = { postMessage: vi.fn() };
  const { window } = new JSDOM(viewer, { runScripts: "outside-only", url: origin + "/html-page-viewer.html" });
  try {
    Object.defineProperty(window, "parent", { value: parent });
    window.eval(window.document.querySelector("script")!.textContent!);
    const send = (data: { html: string; preview?: boolean }) => {
      const event = new window.MessageEvent("message", { data, origin });
      Object.defineProperty(event, "source", { value: parent });
      window.dispatchEvent(event);
    };
    const html = htmlPagePreviewDocument("<h1>Preview</h1>", remote, ":root{color-scheme:dark}");
    send({ html, preview: true });
    const frame = window.document.querySelector("iframe")!;
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(frame.getAttribute("srcdoc")).toBe(html);
    expect(html).toContain("script-src 'none'");
    expect(html).not.toContain("<script>");
    expect(html).toContain(":root{color-scheme:dark}");
    for (const directive of ["style-src 'unsafe-inline'", "font-src data: blob:", "img-src data: blob:", "media-src data: blob:"]) {
      expect(html).toContain(directive + (remote ? " https:;" : ";"));
    }

    const update = htmlPagePreviewDocument("<h1>Preview</h1><p>New</p>", remote, "");
    send({ html: update, preview: true });
    expect(window.document.querySelector("iframe")).toBe(frame);
    expect(frame.srcdoc).toBe(update);
    const setSrcdoc = vi.spyOn(frame, "srcdoc", "set");
    send({ html: update, preview: true });
    expect(setSrcdoc).not.toHaveBeenCalled();

    const final = htmlPageDocument("<h1>Final</h1>", remote, "", undefined, "page-key");
    send({ html: final });
    const finalFrame = window.document.querySelector("iframe")!;
    expect(finalFrame.getAttribute("sandbox")).toBe(HTML_PAGE_SANDBOX);
    expect(finalFrame.srcdoc).toContain("suggestReply");
    expect(frame.isConnected).toBe(false);
  } finally {
    window.close();
  }
});

test("opens each trusted HTTP link directly and keeps the opener and referrer private", () => {
  const html = '<a href="https://example.test/first">First</a><a href="http://example.test/second">Second</a>';
  const { window } = new JSDOM(htmlPageDocument(html, false, "", undefined, undefined, false, true), { runScripts: "outside-only" });
  try {
    const open = vi.fn();
    window.open = open;
    Object.assign(window, { ResizeObserver: class { observe() {} } });
    const listeners = vi.spyOn(window, "addEventListener").mockImplementation(() => {});
    window.eval(window.document.querySelector("script")!.textContent!);
    const click = listeners.mock.calls.find(([type]) => type === "click")?.[1] as EventListener;
    const [first, second] = window.document.querySelectorAll("a");
    for (const [anchor, isTrusted] of [[first, true], [second, true], [first, false]] as const) {
      click({ composedPath: () => [anchor], isTrusted, button: 0, preventDefault: vi.fn() } as unknown as Event);
    }
    expect(open.mock.calls).toEqual([
      ["https://example.test/first", "_blank", "noopener,noreferrer"],
      ["http://example.test/second", "_blank", "noopener,noreferrer"],
    ]);
  } finally {
    window.close();
  }
});

test("binds approved media from the document's own message port", () => {
  const id = crypto.randomUUID();
  const foreign = crypto.randomUUID();
  const markup = `<video poster="artifact:${id.toUpperCase()}"></video><img src="artifact:${id}"><img src="artifact:${foreign}">`;
  const { window } = new JSDOM(htmlPageDocument(markup, false, "", "media-key"), { runScripts: "outside-only" });
  try {
    const createObjectURL = vi.fn(() => "blob:null/media");
    const postMessage = vi.fn();
    const receivePort: { onmessage?: (event: { data: Record<string, Blob> }) => void; close: () => void } = { close: vi.fn() };
    const sendPort = {};
    Object.assign(window, { postMessage, MessageChannel: class { port1 = receivePort; port2 = sendPort; },
      ResizeObserver: class { observe() {} } });
    Object.assign(window.URL, { createObjectURL });
    window.eval(window.document.querySelector("script")!.textContent!);
    expect(postMessage).toHaveBeenCalledWith({ type: "page-media", key: "media-key" }, "*", [sendPort]);
    const files = { [id]: new window.Blob(["bytes"], { type: "image/png" }) };
    window.dispatchEvent(new window.MessageEvent("message", { data: files, origin: "null" }));
    expect(createObjectURL).not.toHaveBeenCalled();
    receivePort.onmessage?.({ data: files });
    window.document.dispatchEvent(new window.Event("DOMContentLoaded"));
    expect(receivePort.close).toHaveBeenCalledOnce();
    expect(createObjectURL).toHaveBeenCalledExactlyOnceWith(files[id]);
    expect(window.document.querySelector("video")?.getAttribute("poster")).toBe("blob:null/media");
    expect([...window.document.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual([
      "blob:null/media", `artifact:${foreign}`,
    ]);
  } finally { window.close(); }
});

test("exposes the Custom data and value methods only in a Custom document", () => {
  const markup = "<canvas></canvas>";
  expect(htmlPageDocument(markup, false, "")).not.toContain("window.ownbot");
  expect(htmlPageDocument(markup, false, "", undefined, "page-key")).not.toContain("setValue:");
  const source = htmlPageDocument(markup, false, "", "media-key", "block-key", true);
  const { window } = new JSDOM(source, { runScripts: "outside-only" });
  type State = { data: unknown; value: unknown; editable: boolean };
  try {
    const postMessage = vi.fn();
    const ports: { onmessage?: (event: { data: string }) => void; postMessage: ReturnType<typeof vi.fn> }[] = [];
    Object.assign(window, { postMessage, TextEncoder, ResizeObserver: class { observe() {} }, MessageChannel: class {
      port1 = { postMessage: vi.fn() };
      port2 = {};
      constructor() { ports.push(this.port1); }
    } });
    const script = window.document.querySelector("script")!;
    Object.defineProperty(window.document, "currentScript", { value: script });
    window.eval(script.textContent!);
    expect(postMessage).toHaveBeenCalledWith({ type: "custom-port", key: "block-key" }, "*", [{}]);
    expect(viewer).toContain('data.key === bridgeKey && event.ports.length === 1');
    const helper = window.ownbot as {
      getData(): unknown; getValue(): unknown; setValue(value: unknown): boolean;
      onChange(listener: (data: unknown, value: unknown, editable: boolean) => void): () => void;
    };
    const connection = ports[1]!;
    const notify = vi.fn();
    const stop = helper.onChange(notify);
    const state = (data: State) => connection.onmessage?.({ data: JSON.stringify(data) });
    expect(helper.setValue("early")).toBe(false);
    state({ data: [1, 2], value: null, editable: true });
    expect(notify).toHaveBeenCalledWith([1, 2], null, true);
    expect(helper.getData()).toEqual([1, 2]);
    expect(helper.getValue()).toBeNull();
    for (const value of [undefined, NaN, "界".repeat(3000), window.JSON.parse('{"constructor":true}')]) {
      expect(helper.setValue(value)).toBe(false);
    }
    expect(connection.postMessage).not.toHaveBeenCalled();
    expect(helper.setValue(window.JSON.parse('{"row":1,"seat":"A1"}'))).toBe(true);
    expect(readCustomPageValue(connection.postMessage.mock.lastCall![0])).toEqual({ row: 1, seat: "A1" });
    stop();
    state({ data: [3], value: true, editable: false });
    expect(notify).toHaveBeenCalledOnce();
    expect(helper.getValue()).toBe(true);
    expect(helper.setValue(false)).toBe(false);
  } finally { window.close(); }
});

test("updates the base theme in place and ignores synthetic clicks", () => {
  const source = htmlPageDocument('<button type="button">Suggest</button>', false, ":root{color-scheme:light}", undefined, "page-key");
  const { window } = new JSDOM(source, { runScripts: "outside-only" });
  try {
    const script = window.document.querySelector("script")!;
    Object.defineProperty(window.document, "currentScript", { value: script });
    const postMessage = vi.fn();
    const port: { postMessage: typeof postMessage; onmessage?: (event: { data: object }) => void } = { postMessage };
    Object.assign(window, { postMessage: vi.fn(), ResizeObserver: class { observe() {} },
      MessageChannel: class { port1 = port; port2 = {}; } });
    window.eval(script.textContent!);
    const button = window.document.querySelector("button")!;
    const suggest = () => window.ownbot.suggestReply("Show more.");
    expect(suggest()).toBe(false);
    button.onclick = () => expect(suggest()).toBe(false);
    button.click();
    expect(postMessage).not.toHaveBeenCalled();
    port.onmessage?.({ data: { type: "theme", css: ":root{color-scheme:dark}" } });
    expect(script.previousElementSibling?.textContent).toBe(":root{color-scheme:dark}");
    expect(window.document.querySelector("button")).toBe(button);
  } finally { window.close(); }
});

test.each(["<!DOCTYPE html>", " &lt;!doctype html&gt;"])("drops the page's own leading doctype (%s)", (doctype) => {
  const page = htmlPageDocument(`${doctype}<main>Weather</main>`, false, "");
  expect(page).toMatch(/<\/script><main>Weather<\/main>$/);
});

test("accepts only strict height and link messages from the exact opaque frame", () => {
  const frame = {} as Window;
  const other = {} as Window;
  const read = (data: unknown, source = frame, origin = "null") => readHtmlPageMessage({ data, source, origin } as MessageEvent, frame);
  expect(read({ type: "height", height: 1e10 })).toEqual({ type: "height", height: 2000 });
  expect(read({ type: "height", height: -5 })).toEqual({ type: "height", height: 80 });
  expect(read({ type: "height", height: 101.2 })).toEqual({ type: "height", height: 102 });
  expect(read({ type: "height", height: 90 }, other)).toBeUndefined();
  expect(read({ type: "height", height: 90 }, frame, "https://example.test")).toBeUndefined();
  for (const data of [{ type: "height", height: Infinity }, { type: "height", height: "180" }, { type: "close" },
    { type: "height", height: 180, url: "https://example.test" }, { type: "link", url: "javascript:alert(1)" },
    { type: "link", url: "https://username:password@example.test" }]) expect(read(data)).toBeUndefined();
  expect(read({ type: "link", url: "https://example.test/guide" })).toEqual({ type: "link", url: "https://example.test/guide" });
});

test.each(["dark", "light"])("the viewer takes the %s scheme from its frame URL, not from the system", (scheme) => {
  expect(viewer).not.toContain("light dark");
  const dom = new JSDOM(viewer, { url: `http://localhost/html-page-viewer.html#${scheme}`, runScripts: "dangerously" });
  try {
    expect(dom.window.document.documentElement.style.getPropertyValue("color-scheme")).toBe(scheme);
  } finally { dom.window.close(); }
});

test("the page reports its height with the body margin, so it does not scroll inside its frame", async () => {
  const markup = `<style>body{margin:16px}</style><p>Page</p><script>
    window.heights = [];
    window.ResizeObserver = class { observe() {} };
    document.body.getBoundingClientRect = () => ({ top: 16, bottom: 956, height: 940 });
    Object.defineProperty(document.body, "scrollHeight", { value: 940 });
    window.parent.postMessage = (message) => window.heights.push(message);
  </script>`;
  const dom = new JSDOM(htmlPageDocument(markup, false, ""), { runScripts: "dangerously" });
  try {
    await vi.waitFor(() => expect(dom.window.heights).toContainEqual({ type: "height", height: 972 }));
  } finally { dom.window.close(); }
});
