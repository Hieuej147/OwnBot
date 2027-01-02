import type { A2uiMediaResolution } from "@ownbot/contracts";
import { createContext, useContext } from "react";

/** What a custom block needs from the visual around it. */
const ScopeContext = createContext<{ near: boolean; botId: string | undefined; revision: number; primary?: string | undefined }>({ near: false, botId: undefined, revision: 1 });
export const VisualScope = ScopeContext.Provider;
export const useVisualScope = () => useContext(ScopeContext);

const MediaContext = createContext<{ resolutions?: A2uiMediaResolution[] | undefined; preview: boolean }>({ preview: false });
export const VisualMediaScope = MediaContext.Provider;
export const useVisualMedia = () => useContext(MediaContext);
