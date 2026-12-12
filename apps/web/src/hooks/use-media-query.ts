import { useSyncExternalStore } from "react";

/** Whether a CSS media query matches now, and again whenever that changes. */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    () => window.matchMedia(query).matches,
  );
}

/** Below Tailwind's md breakpoint (768px): the sidebar is a drawer and the bot panel a sheet. */
export function useIsMobile(): boolean {
  return useMediaQuery("(max-width: 767px)");
}
