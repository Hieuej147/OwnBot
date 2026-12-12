import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createElement, useState } from "react";
import { Link, RouterProvider, createMemoryRouter, useNavigate } from "react-router-dom";
import { button, click, mount, type Mounted } from "../bots/connectors/test-dom";
import { DraftGuard, useDraftState, useLeaveGuard } from "./draft-guard";

let mounted: Mounted | undefined;
beforeEach(() => {
  for (const key of ["Node", "NodeFilter", "Element", "Event", "CustomEvent", "MutationObserver", "HTMLInputElement", "KeyboardEvent", "PointerEvent"] as const) if (key in window) vi.stubGlobal(key, window[key as keyof Window]);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
});
afterEach(() => { mounted?.unmount(); mounted = undefined; vi.unstubAllGlobals(); });

function Editor() {
  const [dirty, setDirty] = useState(false);
  useDraftState(dirty);
  const leave = useLeaveGuard();
  const navigate = useNavigate();
  return createElement("div", null,
    createElement("button", { type: "button", onClick: () => setDirty(true) }, "Edit"),
    createElement("button", { type: "button", onClick: () => leave(() => void navigate("/bots/b/instructions")) }, "Next section"),
    createElement(Link, { to: "/elsewhere" }, "Elsewhere"));
}

async function show() {
  const router = createMemoryRouter([
    { path: "/bots/b/general", element: createElement(DraftGuard, { blockNavigation: true, children: createElement(Editor) }) },
    { path: "*", element: createElement("p", null, "Left the page") },
  ], { initialEntries: ["/bots/b/general"] });
  mounted = await mount(createElement(RouterProvider, { router }));
  return { root: document.body, router };
}
const link = (root: HTMLElement) => [...root.querySelectorAll("a")].find((anchor) => anchor.textContent === "Elsewhere")!;

test("a route change away from an unsaved draft asks first; Keep editing stays, Discard leaves", async () => {
  const { root, router } = await show();
  await click(button(root, "Edit"));
  await click(link(root));
  expect(root.textContent).toContain("Discard unsaved changes?");
  expect(router.state.location.pathname).toBe("/bots/b/general");
  await click(button(root, "Keep editing"));
  expect(router.state.location.pathname).toBe("/bots/b/general");
  expect(root.textContent).not.toContain("Discard unsaved changes?");

  await click(link(root));
  await click(button(root, "Discard changes"));
  expect(router.state.location.pathname).toBe("/elsewhere");
  expect(root.textContent).toContain("Left the page");
});

test("without a draft the route changes at once", async () => {
  const { root, router } = await show();
  await click(link(root));
  expect(router.state.location.pathname).toBe("/elsewhere");
});

test("a navigation the person already agreed to discard for is not asked about twice", async () => {
  const { root, router } = await show();
  await click(button(root, "Edit"));
  await click(button(root, "Next section"));
  expect(root.textContent).toContain("Discard unsaved changes?");
  await click(button(root, "Discard changes"));
  expect(router.state.location.pathname).toBe("/bots/b/instructions");
  expect(root.textContent).not.toContain("Discard unsaved changes?");
});
