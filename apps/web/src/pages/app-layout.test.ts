import { createElement } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { expect, test, vi } from "vitest";
import { button, click, mount } from "../components/bots/connectors/test-dom";
import AppLayout from "./app-layout";

const command = vi.hoisted(() => ({ mutate: vi.fn(), reset: vi.fn() }));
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
  useProviderCommand: () => command,
  isProviderSettingsForbidden: () => false,
}));
vi.mock("../components/layout/app-sidebar", () => ({ default: () => null }));
vi.mock("../components/layout/user-menu", () => ({ default: () => null }));
vi.mock("../components/layout/provider-rail", () => ({ ProviderRail: () => null }));

// jsdom draws no frames; Base UI waits for one before it ends a toast's exit.
vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => setTimeout(() => run(0), 0));
vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
vi.stubGlobal("localStorage", window.localStorage);

function layout() {
  return createElement(MemoryRouter, null, createElement(Routes, null,
    createElement(Route, { element: createElement(AppLayout) },
      createElement(Route, { index: true, element: createElement("section", { "aria-label": "Chat" }) })),
  ));
}
const notices = () => document.querySelector<HTMLElement>("[aria-label='Notifications']")!;

test("an update offer is a toast outside the chat, and closing it hides that version for good", async () => {
  let mounted = await mount(layout());
  try {
    expect(notices().textContent).toContain("Codex update available");
    expect(notices().textContent).toContain("v1.0.0 → v1.1.0");
    expect(mounted.container.querySelector("[aria-label='Chat']")!.childElementCount).toBe(0);
    expect(mounted.container.contains(notices())).toBe(false);
    await click(button(notices(), "Update"));
    expect(command.mutate).toHaveBeenCalledExactlyOnceWith({ action: "update", version: "1.1.0" });
    await click(button(notices(), "Dismiss Codex update"));
    expect(notices().querySelector("[role='dialog']:not([data-ending-style])")).toBeNull();
    mounted.unmount();
    mounted = await mount(layout());
    expect(notices().textContent).not.toContain("Codex");
  } finally {
    mounted.unmount();
  }
});
