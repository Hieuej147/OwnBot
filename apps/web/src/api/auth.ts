import { type AuthConfigResponse, type AuthProviderId, type MeResponse, AuthConfigResponseSchema, MeResponseSchema, SignInResponseSchema, SignOutResponseSchema } from "@ownbot/contracts";
import { apiFetch, apiJson } from "./client";

/** How this deployment signs people in (public). */
export async function getAuthConfig(): Promise<AuthConfigResponse> {
  return AuthConfigResponseSchema.parse(await apiJson("/api/auth-config"));
}

/** Who the session is; ApiError 401 when there is none. */
export async function getMe(): Promise<MeResponse> {
  return MeResponseSchema.parse(await apiJson("/api/me"));
}

/**
 * Starts a sign-in with an identity provider: better-auth answers with the provider's URL, and the
 * browser goes there; the provider sends it back to `returnTo` with a session cookie, or to the
 * sign-in page with ?error=.
 */
export async function startSignIn(provider: AuthProviderId, returnTo: string, navigate: (url: string) => void): Promise<void> {
  const { url } = SignInResponseSchema.parse(await apiJson<unknown>("/api/auth/sign-in/social", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider, callbackURL: returnTo, errorCallbackURL: returnTo }),
  }));
  navigate(url);
}

/** Ends the session (the server deletes it, so it is out at once). */
export async function signOut(): Promise<void> {
  // Behind the edge proxy a bodiless POST still reaches better-auth with a body stream, which it
  // refuses (415) unless the request is JSON.
  const response = await apiFetch("/api/auth/sign-out", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  if (response.ok) SignOutResponseSchema.parse(await response.json());
}
