import { createElement } from "react";
import { MemoryRouter, Route, Routes, useOutletContext } from "react-router-dom";
import { expect, test, vi } from "vitest";
import type { AppFrame } from "../app/use-app-frame";
import { button, click, mount } from "../components/bots/connectors/test-dom";
import AppLayout from "./app-layout";

vi.mock("../app/use-app-frame", () => ({
  useAppFrameController: () => ({
    me: { id: "test-owner", role: "owner" }, isChat: true, isMobile: false, drawerOpen: false,
    botList: { data: [] }, pages: { bots: "/bots" }, frame: {},
  }),
}));
vi.mock("../lib/providers/queries", () => ({
  useProviderSettings: () => ({ data: { providers: [{
    id: "codex", status: "ready", version: "1.0.0", updateVersion: "1.1.0", versions: [], acceptsKey: false,
  }] } }),
  useProviderCommand: () => ({ reset: vi.fn() }),
  isProviderSettingsForbidden: () => false,
}));
vi.mock("../components/layout/app-sidebar", () => ({ default: () => null }));
vi.mock("../components/layout/user-menu", () => ({ default: () => null }));
vi.mock("../components/layout/provider-rail", () => ({ ProviderRail: () => null }));

test("provider updates float inside the chat and leave the computer controls outside the overlay", async () => {
  function ChatAndComputer() {
    const { chatOverlay } = useOutletContext<AppFrame>();
    return createElement("div", null,
      createElement("section", { "aria-label": "Chat" }, chatOverlay),
      createElement("section", { "aria-label": "Computer" }, createElement("button", null, "Start"), createElement("button", null, "Open")),
    );
  }
  const mounted = await mount(createElement(MemoryRouter, null, createElement(Routes, null,
    createElement(Route, { element: createElement(AppLayout) }, createElement(Route, { index: true, element: createElement(ChatAndComputer) })),
  )));
  try {
    const notice = mounted.container.querySelector<HTMLElement>("[aria-label='Provider updates']")!;
    expect(notice.classList.contains("absolute")).toBe(true);
    expect(notice.closest("[aria-label='Chat']")).not.toBeNull();
    expect(notice.classList.contains("pointer-events-none")).toBe(true);
    expect(notice.classList.contains("overflow-y-auto")).toBe(true);
    const status = notice.querySelector("[role='status']")!;
    expect(status.textContent).toContain("update available");
    expect(status.closest(".pointer-events-auto")).not.toBeNull();
    const panel = mounted.container.querySelector<HTMLElement>("[aria-label='Computer']")!;
    expect(button(panel, "Start").disabled).toBe(false);
    expect(button(panel, "Open").disabled).toBe(false);
    await click(button(notice, "Dismiss Codex update"));
    expect(notice.children).toHaveLength(0);
  } finally {
    mounted.unmount();
  }
});
