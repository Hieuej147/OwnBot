import { useQuery } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import { getMe as fetchMe } from "../../api/auth";
import { adoptBrowserTimezone } from "../routines/account-timezone";

export async function getMe() {
  const { user, timezone } = await fetchMe();
  if (timezone === null) await adoptBrowserTimezone().catch(() => {});
  return user;
}

/** Who is signed in (cached for the session); the server still guards every admin route. */
export function useMe() {
  return useQuery({ queryKey: queryKeys.me, queryFn: getMe, staleTime: Infinity });
}

export { getAuthConfig, signOut, startSignIn } from "../../api/auth";
export { ApiError, onUnauthorized } from "../../api/client";
export { acceptInvitation } from "../../api/host-membership";
