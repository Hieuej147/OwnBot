import { createContext, useContext } from "react";

/** What a custom block needs from the visual around it. */
const ScopeContext = createContext<{ near: boolean; botId: string | undefined; revision: number }>({ near: false, botId: undefined, revision: 1 });
export const VisualScope = ScopeContext.Provider;
export const useVisualScope = () => useContext(ScopeContext);
