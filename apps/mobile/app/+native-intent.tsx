import { redirectChatLink } from "../lib/inbox/chat-link";
import { redirectBrowserSignInLink } from "../lib/session/browser-sign-in-link";

export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }) {
  const signIn = redirectBrowserSignInLink(path, initial);
  return signIn === undefined ? redirectChatLink({ path, initial }) : signIn;
}
