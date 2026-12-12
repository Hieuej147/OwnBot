export function fakeCodexAppServer(
  send: (message: object) => void,
  log: (entry: Record<string, unknown>) => void,
): (message: unknown) => void;
