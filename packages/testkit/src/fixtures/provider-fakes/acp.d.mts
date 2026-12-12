export function fakeAcp(
  send: (message: Record<string, unknown>) => void,
  log: (entry: Record<string, unknown>) => void,
  argv: string[],
  authFailure?: string,
  signedInFromFile?: boolean,
): (message: Record<string, unknown>) => void;
