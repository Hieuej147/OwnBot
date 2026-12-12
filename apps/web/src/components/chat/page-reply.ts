import { createContext, type RefObject } from "react";

export type SuggestPageReply = (text: string, beforeFocus?: () => void) => void;

export const PageReplyContext = createContext<RefObject<SuggestPageReply | null> | null>(null);
