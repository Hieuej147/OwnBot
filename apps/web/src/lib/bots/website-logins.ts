import type { WebsiteLogin } from "@ownbot/contracts";
export { deleteWebsiteLogin, getWebsiteLogins, saveWebsiteLogin } from "../../api/website-logins";

/** A saved or replaced login takes its place in the list, which stays sorted by name. */
export function withWebsiteLogin(current: WebsiteLogin[] | undefined, login: WebsiteLogin): WebsiteLogin[] {
  return [...(current ?? []).filter((entry) => entry.id !== login.id), login].sort((a, b) => a.name.localeCompare(b.name));
}
