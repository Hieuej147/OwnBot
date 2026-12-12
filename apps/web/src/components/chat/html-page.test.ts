import { Fragment, createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { queryKeys } from "@ownbot/client-core";
import { configureApiClient } from "../../api/client";
import { ChatBotProvider } from "../../lib/chat/chat-bot";
import { mount, settled, type Mounted } from "../bots/connectors/test-dom";
import { useRecentPage } from "../../lib/chat/use-recent-page";
import HtmlPage from "./html-page";

let mounted: Mounted | undefined;
let restore: ReturnType<typeof configureApiClient> | undefined;
afterEach(() => {
  mounted?.unmount();
  if (restore) configureApiClient(restore);
  vi.unstubAllGlobals();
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
  const fetch = vi.fn(async (path: string | Request | URL) => String(path).includes("/artifacts/")
    ? new Response("media bytes", { headers: { "content-type": "video/mp4" } })
    : Response.json({ ...surface, html: source, mediaArtifactIds: [artifactId] }));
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
  mounted = await mount(createElement(QueryClientProvider, { client },
    createElement(ChatBotProvider, { botId, children: createElement(HtmlPage, { surface, threadId }) })));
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
  expect(frame.getAttribute("src")).toBe("/html-page-viewer.html");
  expect(frame.hasAttribute("srcdoc")).toBe(false);
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  await settled(() => frame.dispatchEvent(new window.Event("load")));
  expect(post).toHaveBeenLastCalledWith({ html: expect.stringContaining("img-src data: blob: https:"),
    media: { key: expect.any(String), files: { [artifactId]: expect.any(Blob) } } }, "*");
  const { media: { key, files } } = post.mock.lastCall![0];
  expect(post.mock.lastCall![0].html).toContain(`key: "${key}"`);
  expect(await files[artifactId].text()).toBe("media bytes");
  const send = (source: Window) => window.dispatchEvent(new window.MessageEvent("message", { origin: "null", source, data: { type: "height", height: 100_000 } }));
  await settled(() => send(window));
  expect(frame.parentElement?.style.height).toBe("300px");
  await settled(() => send(frame.contentWindow!));
  expect(frame.parentElement?.style.height).toBe("2000px");

  await settled(() => client.setQueryData(queryKeys.bots, [{ id: botId, remoteFilesInPages: false }]));
  await vi.waitFor(() => expect(post).toHaveBeenLastCalledWith({ html: expect.stringContaining("img-src data: blob:;"),
    media: { key: expect.any(String), files } }, "*"));
  expect(post.mock.lastCall![0].media.key).not.toBe(key);
  await settled(() => setNear(false));
  expect(mounted.container.querySelector("iframe")).toBe(frame);
  expect(fetch).toHaveBeenCalledTimes(2);
  const Seen = ({ id }: { id: string }) => { useRecentPage(id, true); return null; };
  const others = await mount(createElement(Fragment, null, ["b", "c", "d"].map((id) => createElement(Seen, { key: id, id }))));
  expect(mounted.container.querySelector("iframe")).toBeNull();
  expect(mounted.container.textContent).toContain("The page summary.");
  others.unmount();
  client.clear();
});
