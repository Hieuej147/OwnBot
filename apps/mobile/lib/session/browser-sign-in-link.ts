import { MOBILE_SIGN_IN_RETURN, MobileSignInReturnSchema } from "@ownbot/contracts";

let pending: string | undefined;
const listeners = new Set<() => void>();

export function redirectBrowserSignInLink(path: string, initial: boolean): string | null | undefined {
  const [destination, query] = path.split(/\?(.*)/s, 2);
  if (destination !== MOBILE_SIGN_IN_RETURN) return undefined;
  const code = query?.startsWith("code=") ? query.slice(5) : undefined;
  const parsed = MobileSignInReturnSchema.shape.code.safeParse(code);
  if (parsed.success) {
    pending = parsed.data;
    listeners.forEach((listener) => listener());
  }
  return initial ? "/" : null;
}

export const pendingBrowserSignIn = {
  current: () => pending,
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  take() {
    const code = pending;
    pending = undefined;
    listeners.forEach((listener) => listener());
    return code;
  },
};
