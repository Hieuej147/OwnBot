import { Fragment, createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { queryKeys } from "@ownbot/client-core";
import { configureApiClient } from "../../api/client";
import { ChatBotProvider } from "../../lib/chat/chat-bot";
import { clearActiveRun, setActiveRun } from "../../lib/chat/active-run";
import { button, mount, settled, type Mounted } from "../bots/connectors/test-dom";
import { useRecentPage } from "../../lib/chat/use-recent-page";
import { A2uiSurfacePart } from "./a2ui-surface";
import HtmlPage from "./html-page";
import { PageReplyContext } from "./page-reply";

let mounted: Mounted | undefined;
let restore: ReturnType<typeof configureApiClient> | undefined;
afterEach(() => {
  mounted?.unmount();
  if (restore) configureApiClient(restore);
  vi.unstubAllGlobals();
});

test("keeps the preview height until the final frame reports its own height", async () => {
  const botId = crypto.randomUUID();
  const threadId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const surfaceId = crypto.randomUUID();
  const surface = { surfaceId, anchorMessageId: crypto.randomUUID(), toolCallId: crypto.randomUUID(),
    botName: "Atlas", summary: "The page summary.", revision: 1, htmlPage: { title: "Plans", height: 180, width: "wide" } };
  const preview = { surfaceId, runId, status: "building", tool: "html_render", progressTokens: 20 };
  const client = new QueryClient();
  client.setQueryData(queryKeys.bots, [{ id: botId }]);
  client.setQueryData(queryKeys.threadSurface(threadId, surfaceId), { ...surface, html: "<p>Final page</p>" });
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  const view = (data: unknown) => createElement(QueryClientProvider, { client },
    createElement(ChatBotProvider, { botId, children: createElement(A2uiSurfacePart, { threadId, data }) }));
  setActiveRun(threadId, runId);
  try {
    mounted = await mount(view(preview));
    const slot = mounted.container.firstElementChild;
    expect(slot?.textContent).toContain("Building page…");
    await mounted.rerender(view({ ...preview, page: { title: "Plans", width: "wide", html: "<p>First</p>" } }));
    const frame = mounted.container.querySelector("iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    await settled(() => frame.dispatchEvent(new window.Event("load")));
    const first = post.mock.lastCall![0].html as string;
    expect(first).toContain("script-src 'none'");
    expect(first).toContain("img-src data: blob:;");
    expect(first).not.toContain("<script>");
    expect(post).toHaveBeenLastCalledWith({ html: first, preview: true }, "*");
    expect(frame.parentElement?.style.height).toBe("320px");
    expect(slot?.getAttribute("data-width")).toBe("wide");
    post.mockClear();
    await mounted.rerender(view({ ...preview, page: { title: "Plans", width: "wide", html: "<p>First</p><p>Second</p>" } }));
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.lastCall![0].html).toContain("<p>Second</p>");
    expect(frame.parentElement?.style.height).toBe("320px");

    await mounted.rerender(view(surface));
    await vi.waitFor(() => expect(mounted!.container.querySelectorAll("iframe")).toHaveLength(2));
    const finalFrame = mounted.container.querySelector<HTMLIFrameElement>("section iframe")!;
    expect(mounted.container.firstElementChild).toBe(slot);
    expect(frame.isConnected).toBe(true);
    expect(slot?.textContent).not.toContain("Building page…");
    await settled(() => window.dispatchEvent(new window.MessageEvent("message", {
      source: finalFrame.contentWindow!, origin: "null", data: { type: "ready" },
    })));
    expect(mounted.container.querySelector("iframe")).toBe(finalFrame);
    expect(frame.isConnected).toBe(false);
    expect(finalFrame.closest("[inert]")).toBeNull();
    expect(finalFrame.parentElement?.style.height).toBe("320px");
    await settled(() => window.dispatchEvent(new window.MessageEvent("message", {
      source: finalFrame.contentWindow!, origin: "null", data: { type: "height", height: 245 },
    })));
    expect(finalFrame.parentElement?.style.height).toBe("245px");
  } finally {
    await settled(() => clearActiveRun(threadId, runId));
    client.clear();
  }
});

test("shows a transparent inline page and opens its controls with the keyboard", async () => {
  const threadId = crypto.randomUUID();
  const surface = { surfaceId: crypto.randomUUID(), anchorMessageId: "answer", toolCallId: "page",
    botName: "Atlas", summary: "The page summary.", revision: 1, htmlPage: { title: "Sample page" } };
  const client = new QueryClient();
  client.setQueryData(queryKeys.threadSurface(threadId, surface.surfaceId), { ...surface, html: "<p>Page</p>" });
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  // The options menu animates its opening.
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(ChatBotProvider, { botId: crypto.randomUUID(), children: createElement(HtmlPage, { surface, threadId }) })));
  const section = mounted.container.querySelector("section")!;
  const frame = section.querySelector("iframe")!;
  expect(section.className).not.toMatch(/(?:^|\s)(?:border|bg)-?\S*/);
  expect(section.querySelector("header")).toBeNull();
  expect(section.querySelector("figcaption")?.textContent).toBe("Sample page");
  expect(frame.style.backgroundColor).toBe("transparent");
  expect(document.getElementById(frame.getAttribute("aria-describedby")!)?.textContent).toBe(surface.summary);
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  await settled(() => frame.dispatchEvent(new window.Event("load")));
  expect(post.mock.lastCall?.[0].html).toContain("background:transparent");
  // A frame whose document takes another color scheme gets an opaque backdrop: white behind light text in a dark app.
  expect(frame.getAttribute("src")).toBe("/html-page-viewer.html#light");
  expect(post.mock.lastCall?.[0].html).toContain("color-scheme:light !important");

  const options = button(section, "Page options");
  await settled(() => options.focus());
  expect(document.activeElement).toBe(options);
  await settled(() => options.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  expect(options.getAttribute("aria-expanded")).toBe("true");
  const menu = document.querySelector('[role="menu"]')!;
  expect(menu.textContent).toContain("Full screen");
  expect(menu.textContent).toContain("Copy summary");
  expect(menu.querySelector('a[download]')?.getAttribute("href")).toContain(surface.surfaceId);
  client.clear();
});

test("brings the link a page asks to open into view, since it shows above a page that may be scrolled past", async () => {
  const threadId = crypto.randomUUID();
  const surface = { surfaceId: crypto.randomUUID(), anchorMessageId: "answer", toolCallId: "page",
    botName: "Atlas", summary: "The page summary.", revision: 1, htmlPage: { title: "Sample page" } };
  const client = new QueryClient();
  client.setQueryData(queryKeys.threadSurface(threadId, surface.surfaceId), { ...surface, html: "<p>Page</p>" });
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  const scrolled: Element[] = [];
  const scrollIntoView = window.Element.prototype.scrollIntoView;
  window.Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
  try {
    mounted = await mount(createElement(QueryClientProvider, { client }, createElement(ChatBotProvider, { botId: crypto.randomUUID(), children: createElement(HtmlPage, { surface, threadId }) })));
    const frame = mounted.container.querySelector("iframe")!;
    await settled(() => window.dispatchEvent(new window.MessageEvent("message", {
      source: frame.contentWindow!, origin: "null", data: { type: "link", url: "https://example.com/docs" },
    })));
    const open = [...mounted.container.querySelectorAll("a")].find((anchor) => anchor.textContent === "Open example.com");
    expect(open?.getAttribute("href")).toBe("https://example.com/docs");
    expect(scrolled).toContain(open?.parentElement);
  } finally {
    window.Element.prototype.scrollIntoView = scrollIntoView;
    client.clear();
  }
});

test("keeps a visible border and the summary when a page is unavailable", async () => {
  const threadId = crypto.randomUUID();
  const surface = { surfaceId: crypto.randomUUID(), anchorMessageId: "answer", toolCallId: "page",
    botName: "Atlas", summary: "The page summary.", revision: 1, htmlPage: { title: "Plans" } };
  restore = configureApiClient({ fetch: async () => Response.json({ error: "not_found" }, { status: 404 }) });
  const client = new QueryClient();
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(ChatBotProvider, { botId: crypto.randomUUID(), children: createElement(HtmlPage, { surface, threadId }) })));
  await vi.waitFor(() => {
    const section = mounted!.container.querySelector("section")!;
    expect(section.classList.contains("border")).toBe(true);
    expect(section.querySelector('[role="alert"]')?.textContent).toContain("Could not show this visual");
    expect(section.textContent).toContain(surface.summary);
    expect(section.querySelector("iframe")).toBeNull();
  });
  client.clear();
});

test("fetches a nearby page, responds only to its frame, and keeps the last three pages loaded", async () => {
  const botId = crypto.randomUUID();
  const threadId = crypto.randomUUID();
  const surfaceId = crypto.randomUUID();
  const artifactId = crypto.randomUUID();
  const foreignId = crypto.randomUUID();
  const source = `<h1>Hello from the page</h1><video src="artifact:${artifactId}"></video><img src="artifact:${foreignId}">`;
  const surface = {
    surfaceId, anchorMessageId: crypto.randomUUID(), toolCallId: crypto.randomUUID(), revision: 1,
    botName: "Atlas", summary: "The page summary.", htmlPage: { title: "Example", height: 300 },
  };
  let body = { ...surface, html: source, mediaArtifactIds: [artifactId] };
  const fetch = vi.fn(async (path: string | Request | URL) => String(path).includes("/artifacts/")
    ? new Response("media bytes", { headers: { "content-type": "video/mp4" } })
    : Response.json(body));
  restore = configureApiClient({ fetch });
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  vi.stubGlobal("MutationObserver", window.MutationObserver);
  let setNear!: (visible: boolean) => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
      setNear = (isIntersecting) => callback([{ isIntersecting }]);
    }
    observe() {}
    disconnect() {}
  });

  const client = new QueryClient();
  client.setQueryData(queryKeys.bots, [{ id: botId, remoteFilesInPages: true }]);
  const suggest = vi.fn();
  const pageReply = { current: suggest };
  const view = (header = surface) => createElement(QueryClientProvider, { client },
    createElement(ChatBotProvider, { botId, children: createElement(PageReplyContext.Provider, { value: pageReply },
      createElement(HtmlPage, { surface: header, threadId })) }));
  mounted = await mount(view());
  expect(mounted.container.querySelector('section[aria-label="Page made by Atlas"]')).not.toBeNull();
  expect(mounted.container.querySelector("header, h3")).toBeNull();
  expect(mounted.container.querySelector("iframe")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  await settled(() => setNear(true));
  await vi.waitFor(() => expect(mounted!.container.querySelector("iframe")).not.toBeNull());
  expect(fetch).toHaveBeenCalledWith(`/api/threads/${threadId}/surfaces/${surfaceId}`, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(fetch).toHaveBeenCalledWith(`/api/artifacts/${artifactId}/content`, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(fetch).toHaveBeenCalledTimes(2);
  const frame = mounted.container.querySelector("iframe")!;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(frame.getAttribute("src")).toBe("/html-page-viewer.html#light");
  expect(frame.hasAttribute("srcdoc")).toBe(false);
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  await settled(() => frame.dispatchEvent(new window.Event("load")));
  expect(post).toHaveBeenLastCalledWith({ html: expect.stringContaining("img-src data: blob: https:"),
    media: { key: expect.any(String), files: { [artifactId]: expect.any(Blob) } }, bridgeKey: expect.any(String) }, "*");
  const { bridgeKey, media: { key, files } } = post.mock.lastCall![0];
  expect(post.mock.lastCall![0].html).toContain(`key: "${key}"`);
  expect(await files[artifactId].text()).toBe("media bytes");
  const send = (source: Window) => window.dispatchEvent(new window.MessageEvent("message", { origin: "null", source, data: { type: "height", height: 100_000 } }));
  await settled(() => send(window));
  expect(frame.parentElement?.style.height).toBe("300px");
  await settled(() => send(frame.contentWindow!));
  expect(frame.parentElement?.style.height).toBe("2000px");

  const makePort = () => ({ onmessage: null as ((event: { data: unknown }) => void) | null, postMessage: vi.fn(), close: vi.fn() });
  const primary = makePort();
  const replay = makePort();
  const connect = (port: ReturnType<typeof makePort>, source = frame.contentWindow!, origin = "null", key = bridgeKey) => {
    const event = new window.MessageEvent("message", { origin, source, data: { type: "custom-port", key } });
    Object.defineProperty(event, "ports", { value: [port] });
    window.dispatchEvent(event);
  };
  const opaqueFrame = frame.contentWindow!;
  const sibling = document.createElement("iframe");
  mounted.container.append(sibling);
  await settled(() => {
    connect(replay, sibling.contentWindow!);
    connect(replay, opaqueFrame, "https://example.test");
    connect(replay, opaqueFrame, "null", "wrong-key");
    window.dispatchEvent(new window.MessageEvent("message", { origin: "null", source: opaqueFrame,
      data: { type: "suggest-reply", text: "Untrusted window message" } }));
  });
  sibling.remove();
  expect(replay.onmessage).toBeNull();
  expect(suggest).not.toHaveBeenCalled();
  await settled(() => { connect(primary); connect(replay); });
  expect(replay.onmessage).toBeNull();
  expect(primary.onmessage).toBeTypeOf("function");

  const raf = vi.fn<(callback: FrameRequestCallback) => number>(() => 1);
  vi.stubGlobal("requestAnimationFrame", raf);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const time = vi.spyOn(performance, "now").mockReturnValue(1000);
  const reply = (text: string, extra = {}) => primary.onmessage!({ data: { type: "suggest-reply", text, ...extra } });
  const flush = () => raf.mock.lastCall![0](time());
  try {
    reply("x".repeat(2001));
    expect(raf).not.toHaveBeenCalled();
    reply("Bad shape", { send: true });
    flush();
    expect(suggest).not.toHaveBeenCalled();
    raf.mockClear();
    reply("First");
    reply("Show details");
    expect(raf).toHaveBeenCalledOnce();
    flush();
    expect(suggest).toHaveBeenCalledExactlyOnceWith("Show details", expect.any(Function));
    time.mockReturnValue(1999);
    reply("Too soon");
    flush();
    expect(suggest).toHaveBeenCalledOnce();
    time.mockReturnValue(2000);
    reply("Later");
    flush();
    expect(suggest).toHaveBeenCalledTimes(2);
  } finally { time.mockRestore(); }

  post.mockClear();
  await settled(() => document.documentElement.classList.add("dark"));
  expect(primary.postMessage).toHaveBeenLastCalledWith({ type: "theme", css: expect.stringContaining("color-scheme:dark") });
  expect(post).not.toHaveBeenCalled();
  await settled(() => document.documentElement.classList.remove("dark"));

  await settled(() => client.setQueryData(queryKeys.bots, [{ id: botId, remoteFilesInPages: false }]));
  await vi.waitFor(() => expect(post).toHaveBeenLastCalledWith({ html: expect.stringContaining("img-src data: blob:;"),
    media: { key: expect.any(String), files }, bridgeKey: expect.any(String) }, "*"));
  expect(post.mock.lastCall![0].media.key).not.toBe(key);
  expect(primary.close).toHaveBeenCalledOnce();
  const updated = { ...surface, revision: 2, htmlPage: { title: "Replacement", height: 250, artifactId: crypto.randomUUID() } };
  body = { ...updated, html: "<p>Replacement content</p>", mediaArtifactIds: [] };
  await mounted.rerender(view(updated));
  await vi.waitFor(() => expect(frame.title).toBe("Replacement"));
  expect(post.mock.lastCall![0]).toMatchObject({ html: expect.stringContaining(body.html) });
  expect(frame.parentElement?.style.height).toBe("250px");
  await settled(() => send(frame.contentWindow!));
  const sized = frame.parentElement!;
  await settled(() => setNear(false));
  expect(mounted.container.querySelector("iframe")).toBe(frame);
  expect(fetch).toHaveBeenCalledTimes(3);
  const Seen = ({ id }: { id: string }) => { useRecentPage(id, true); return null; };
  const others = await mount(createElement(Fragment, null, ["b", "c", "d"].map((id) => createElement(Seen, { key: id, id }))));
  expect(mounted.container.querySelector("iframe")).toBeNull();
  expect(mounted.container.textContent).toContain("The page summary.");
  expect(sized.isConnected).toBe(true);
  expect(sized.style.height).toBe("2000px");
  others.unmount();
  client.clear();
});
