import { afterEach, expect, test } from "vitest";
import { createElement, useEffect } from "react";
import { mount, settled, type Mounted } from "../components/bots/connectors/test-dom";
import { useSidebarDrawer } from "./use-sidebar-drawer";

/** A matchMedia whose answers the test flips; listeners hear each flip like a window resize. */
function controllableMedia(width: number) {
  const listeners = new Set<() => void>();
  let current = width;
  const matches = (query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query);
    const min = /min-width:\s*(\d+)px/.exec(query);
    return (max ? current <= Number(max[1]) : true) && (min ? current >= Number(min[1]) : true);
  };
  window.matchMedia = ((query: string) => ({
    get matches() { return matches(query); },
    media: query,
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  })) as unknown as typeof window.matchMedia;
  return { resize(next: number) { current = next; for (const listener of listeners) listener(); } };
}

let mounted: Mounted | undefined;
afterEach(() => { mounted?.unmount(); mounted = undefined; });

test("a layout change never renders the open drawer in the new layout", async () => {
  const media = controllableMedia(390);
  const renders: { isMobile: boolean; drawerOpen: boolean }[] = [];
  function Probe() {
    const { isMobile, drawerOpen, setDrawerOpen } = useSidebarDrawer();
    renders.push({ isMobile, drawerOpen });
    useEffect(() => setDrawerOpen(true), [setDrawerOpen]);
    return null;
  }
  mounted = await mount(createElement(Probe));
  expect(renders.at(-1)).toEqual({ isMobile: true, drawerOpen: true });
  await settled(() => media.resize(1400));
  // An open-then-closed sheet starts an exit transition that never runs and stays on screen invisibly.
  expect(renders.filter((render) => !render.isMobile && render.drawerOpen)).toEqual([]);
  expect(renders.at(-1)).toEqual({ isMobile: false, drawerOpen: false });
  await settled(() => media.resize(390));
  expect(renders.at(-1)).toEqual({ isMobile: true, drawerOpen: false });
});
