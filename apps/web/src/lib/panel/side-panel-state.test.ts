import { JSDOM } from "jsdom";
import { createElement, useEffect } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  readSidePanelState,
  panelTabId,
  sidePanelStorageKey,
  useSidePanelState,
  writeSidePanelState,
  availablePanelFaces,
  type PanelFileTab,
} from "./side-panel-state";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  IS_REACT_ACT_ENVIRONMENT: true,
});

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

test("remembers open faces per (user, bot) in localStorage and migrates legacy computer state", () => {
  const keyA = sidePanelStorageKey("user-1", "bot-a")!;
  const keyB = sidePanelStorageKey("user-1", "bot-b")!;
  const keyOtherUser = sidePanelStorageKey("user-2", "bot-a")!;

  expect(readSidePanelState(keyA)).toEqual({ open: false, tabs: [], active: null });

  window.localStorage.setItem(keyA, "computer");
  expect(readSidePanelState(keyA)).toEqual({ open: true, tabs: ["computer"], active: "computer" });

  writeSidePanelState(keyA, { open: true, tabs: ["computer", "settings"], active: "settings" });
  writeSidePanelState(keyB, { open: true, tabs: ["routines"], active: "routines" });

  expect(readSidePanelState(keyA)).toEqual({ open: true, tabs: ["computer", "settings"], active: "settings" });
  expect(readSidePanelState(keyB)).toEqual({ open: true, tabs: ["routines"], active: "routines" });
  expect(readSidePanelState(keyOtherUser)).toEqual({ open: false, tabs: [], active: null });
});

test("handles localStorage failures gracefully with try/catch", () => {
  const key = sidePanelStorageKey("user-1", "bot-a")!;
  const proto = Object.getPrototypeOf(window.localStorage) as Storage;
  vi.spyOn(proto, "getItem").mockImplementation(() => {
    throw new Error("storage blocked");
  });
  vi.spyOn(proto, "setItem").mockImplementation(() => {
    throw new Error("quota exceeded");
  });
  vi.spyOn(proto, "removeItem").mockImplementation(() => {
    throw new Error("storage blocked");
  });

  expect(readSidePanelState(key)).toEqual({ open: false, tabs: [], active: null });
  expect(() => writeSidePanelState(key, { open: true, tabs: ["files"], active: "files" })).not.toThrow();
  expect(() => writeSidePanelState(key, { open: false, tabs: [], active: null })).not.toThrow();
});

test("useSidePanelState isolates remembered faces when switching bots", async () => {
  const keyA = sidePanelStorageKey("user-1", "bot-a")!;
  const keyB = sidePanelStorageKey("user-1", "bot-b")!;
  writeSidePanelState(keyA, { open: true, tabs: ["settings"], active: "settings" });
  writeSidePanelState(keyB, { open: true, tabs: ["files"], active: "files" });

  let latest!: ReturnType<typeof useSidePanelState>;
  function Harness({ botId }: { botId: string }) {
    const state = useSidePanelState("user-1", botId, false);
    useEffect(() => {
      latest = state;
    });
    return null;
  }

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(Harness, { botId: "bot-a" }));
    });
    expect(latest.open).toBe(true);
    expect(latest.active).toBe("settings");

    await act(async () => {
      root.render(createElement(Harness, { botId: "bot-b" }));
    });
    expect(latest.open).toBe(true);
    expect(latest.active).toBe("files");
    expect(readSidePanelState(keyA).active).toBe("settings");

    await act(async () => {
      latest.openFace("routines");
    });
    expect(latest.tabs).toEqual(["files", "routines"]);
    expect(latest.active).toBe("routines");
    expect(readSidePanelState(keyB)).toEqual({ open: true, tabs: ["files", "routines"], active: "routines" });

    await act(async () => latest.selectTab("files"));
    await act(async () => latest.closeTab("files"));
    expect(latest.active).toBe("routines");

    await act(async () => latest.closePanel());
    expect(latest.open).toBe(false);
    expect(latest.tabs).toEqual(["routines"]);

    await act(async () => latest.toggleOpen());
    expect(latest.active).toBe("routines");
    await act(async () => latest.closeTab("routines"));
    expect(latest.open).toBe(true);
    expect(latest.active).toBeNull();
    expect(latest.tabs).toEqual([]);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

const id = "11111111-1111-4111-8111-111111111111";
const file: PanelFileTab = {
  artifactId: id, name: "Report.md", sizeBytes: 8, mediaType: "text/markdown",
  previewPath: `/api/artifacts/${id}/content?preview=1`, downloadHref: `/api/artifacts/${id}/content`,
};

test("keeps file tabs in memory and restores the last selected fixed face after reload", () => {
  const key = sidePanelStorageKey("user-1", "bot-a")!;
  const fixed = { open: true, tabs: ["files", "settings"], active: "settings" } as const;
  writeSidePanelState(key, { ...fixed, tabs: [...fixed.tabs] });
  writeSidePanelState(key, { ...fixed, tabs: [...fixed.tabs, file], active: panelTabId(file) });
  expect(JSON.parse(window.localStorage.getItem(key)!)).toEqual(fixed);
  expect(readSidePanelState(key)).toEqual(fixed);

  window.localStorage.setItem(key, JSON.stringify({ open: true, tabs: [file, "settings", "settings", 42], active: panelTabId(file) }));
  expect(readSidePanelState(key)).toEqual({ open: true, tabs: ["settings"], active: "settings" });
  window.localStorage.setItem(key, "{invalid");
  expect(readSidePanelState(key)).toEqual({ open: false, tabs: [], active: null });
});

test("dropping the last visible file closes and restores the panel width, and bot switches drop file tabs", async () => {
  let latest!: ReturnType<typeof useSidePanelState>;
  function Harness({ botId }: { botId: string }) {
    const state = useSidePanelState(undefined, botId, false);
    useEffect(() => { latest = state; });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Harness, { botId: "bot-a" })));
    await act(async () => latest.openFace("computer"));
    await act(async () => latest.openFile(file));
    await act(async () => latest.toggleExpanded());
    expect(latest.active).toBe(panelTabId(file));

    await act(async () => latest.closeTab(panelTabId(file), ["routines", "settings"]));
    expect(latest.tabs).toEqual(["computer"]);
    expect(latest.open).toBe(false);
    expect(latest.expanded).toBe(false);

    await act(async () => latest.openFile(file));
    await act(async () => root.render(createElement(Harness, { botId: "bot-b" })));
    expect(latest.tabs).toEqual([]);
    expect(latest.open).toBe(false);
    await act(async () => root.render(createElement(Harness, { botId: "bot-a" })));
    expect(latest.tabs).toEqual([]);
  } finally {
    act(() => root.unmount());
  }
});

test("a bot's panel offers its computer, files and routines whatever runs it; a group chat has no bot computer", () => {
  expect(availablePanelFaces({ threadId: undefined, groupChat: undefined })).toEqual(["computer", "files", "routines", "settings"]);
  expect(availablePanelFaces({ threadId: "t", groupChat: false })).toEqual(["computer", "files", "routines", "settings"]);
  expect(availablePanelFaces({ threadId: "t", groupChat: true })).toEqual(["routines", "settings"]);
  expect(availablePanelFaces({ threadId: "t", groupChat: undefined })).toEqual(["routines", "settings"]);
  expect(availablePanelFaces({ threadId: "t", groupChat: false, remote: true })).toEqual(["routines", "settings"]);
  expect(availablePanelFaces({ threadId: undefined, groupChat: undefined, remote: true })).toEqual(["routines", "settings"]);
});
