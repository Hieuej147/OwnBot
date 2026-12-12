import { useOutletContext } from "react-router-dom";

/** What a settings or admin page gets from its layout: the drawer toggle on mobile. */
export interface PageSidebar { openSidebar: (() => void) | undefined }

export function usePageSidebar(): PageSidebar {
  return useOutletContext<PageSidebar>();
}
