import { useState } from "react";
import { useIsMobile } from "./use-media-query";

/** Below md the sidebar is a drawer; it starts closed and closes whenever the layout changes. */
export function useSidebarDrawer() {
  const isMobile = useIsMobile();
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Reset while rendering, not in an effect: an effect would first commit the drawer open in the
  // new layout and close it a moment later, and that close never finishes its exit transition.
  const [layoutMobile, setLayoutMobile] = useState(isMobile);
  if (layoutMobile !== isMobile) {
    setLayoutMobile(isMobile);
    setDrawerOpen(false);
  }
  return { isMobile, drawerOpen: layoutMobile === isMobile && drawerOpen, setDrawerOpen };
}
