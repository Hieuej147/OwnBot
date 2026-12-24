import { createContext } from "react";
import type { PanelFileTab } from "../../lib/panel/side-panel-state";

export const OpenFileTabContext = createContext<((file: PanelFileTab) => void) | null>(null);
