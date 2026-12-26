export function fakeClaude(
  send: (message: Record<string, unknown>) => void,
  log: (entry: Record<string, unknown>) => void,
  argv: string[],
  options?: {
    replyOnly?: (text: string) => boolean;
    holdTurn?: (text: string) => boolean;
    releaseTurn?: (text: string) => boolean;
    askQuestion?: (text: string) => boolean;
    nativeQuestion?: (text: string) => boolean;
    confirmCard?: (text: string) => boolean;
    attachReply?: (text: string) => string[] | undefined;
    sendFile?: (text: string) => string | undefined;
    scriptedTurn?: (text: string, session: { pluginDirs: readonly string[]; skillAllowlist: readonly string[] | undefined }) => {
      reply: string; remember?: string; richUi?: readonly Record<string, unknown>[]; htmlPage?: Record<string, unknown>;
      uiUpdate?: Record<string, unknown>; holdAfterUi?: boolean; pauseArgsAfter?: string;
      trace?: readonly { name: string; input: Record<string, unknown>; output: string; failed?: boolean }[];
      vault?: { name: string; origin: string; url: string };
    } | undefined;
    welcomeTurn?: (text: string) => boolean;
    failTurn?: (text: string) => boolean;
  },
): (message: Record<string, unknown>) => void;
