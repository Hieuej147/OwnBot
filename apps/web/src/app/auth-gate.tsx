import { type ComponentProps, type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { IconAlertCircle, IconArrowUpRight, IconBrandGoogle, IconBrandWindows, IconKey, IconLoader2, IconMailForward, IconShieldLock } from "@tabler/icons-react";
import { queryKeys } from "@ownbot/client-core";
import {
  HOST_INVITATION_REQUIRED, HostInviteCodeSchema, MOBILE_SIGN_IN_PAGE, MOBILE_SIGN_IN_RETURN,
  type AuthProviderId,
} from "@ownbot/contracts";
import { decideMobileSignIn, mobileSignInRequest } from "../api/devices";
import { acceptInvitation, ApiError, getAuthConfig, getMe, onUnauthorized, startSignIn } from "../lib/auth/queries";
import { Avatar } from "../components/bots/bot-avatar";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { ONE_SHOT_MS, type AvatarMotionId } from "../lib/avatar/avatar-motion";
import { ChangeFeedReady, useChangeEvents } from "../lib/use-change-events";
import { AttachmentDraftsProvider } from "../lib/chat/attachment-drafts";
import { browserPath, invitationCode, mobileSignInFlow, navigateAway, paths, reloadPage, replaceBrowserLocation, signInLocation, subscribeToInvitationLocation } from "./routes";

/** Where the browser goes to sign in; tests replace it. */
export type Navigate = (url: string) => void;

function AuthenticatedAppFrame({ children }: { children: ReactNode }) {
  const ready = useChangeEvents();
  return <ChangeFeedReady value={ready}><AttachmentDraftsProvider>{children}</AttachmentDraftsProvider></ChangeFeedReady>;
}

const providerIcons = {
  google: IconBrandGoogle,
  microsoft: IconBrandWindows,
  okta: IconShieldLock,
  oidc: IconKey,
} satisfies Record<AuthProviderId, typeof IconKey>;

const brandAvatar = {
  id: "ownbot-brand",
  color: "#3aa3c4",
  avatar: { seed: null, shape: "gem", face: "bead", accessory: "antenna" },
} satisfies ComponentProps<typeof Avatar>["bot"];

type AuthMotion = Extract<AvatarMotionId, "idle" | "waiting" | "failed">;

function AuthScreen({ title, description, children, footer, motion = "idle" }: {
  title: string; description?: string; children: ReactNode; footer?: ReactNode; motion?: AuthMotion;
}) {
  const [hatching, setHatching] = useState(motion === "idle");
  useEffect(() => {
    if (!hatching) return;
    if (motion !== "idle") {
      setHatching(false);
      return;
    }
    const timer = window.setTimeout(() => setHatching(false), ONE_SHOT_MS.hatch);
    return () => window.clearTimeout(timer);
  }, [hatching, motion]);

  return (
    <main className="grid min-h-dvh place-items-center bg-background bg-[radial-gradient(ellipse_at_50%_0%,var(--muted),transparent_65%)] px-4 py-6 sm:py-10">
      <section aria-labelledby="auth-title" className="w-full max-w-[27rem] rounded-3xl border border-border bg-card px-5 py-7 text-card-foreground shadow-xl shadow-black/5 sm:px-9 sm:py-8 dark:shadow-black/20">
        <header className="text-center">
          <div className="mb-5 flex flex-col items-center gap-1">
            <div className="grid size-24 place-items-center rounded-full bg-linear-to-b from-muted to-card">
              <Avatar
                aria-hidden="true"
                bot={brandAvatar}
                size="lg"
                motion={motion === "idle" && hatching ? "hatch" : motion}
                waiting={false}
                className="pointer-events-none"
              />
            </div>
            <span className="text-xl font-bold tracking-tight">OwnBot</span>
          </div>
          <h1 id="auth-title" className="text-2xl font-semibold tracking-tight text-balance sm:text-3xl">{title}</h1>
          {description && <p className="mx-auto mt-2 max-w-64 text-sm leading-relaxed text-pretty text-muted-foreground">{description}</p>}
        </header>
        <div className="mt-6 motion-reduce:[&_button]:translate-none! motion-reduce:[&_button]:transition-none">
          {children}
        </div>
        {footer && <footer className="mt-6 border-t border-border pt-4 text-center text-sm leading-relaxed text-pretty text-muted-foreground">{footer}</footer>}
      </section>
    </main>
  );
}

function AuthStatus({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
      <IconLoader2 aria-hidden="true" className="size-4 shrink-0 motion-safe:animate-spin" />
      {children}
    </p>
  );
}

function AuthNotice({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="flex items-start gap-2 rounded-xl border border-destructive/25 bg-destructive/5 p-3 text-sm leading-relaxed text-destructive">
      <IconAlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

/**
 * Shows the app to a signed-in person (or the single user) and the sign-in page otherwise.
 * Any 401 later (session ended elsewhere, revoked, expired) brings the sign-in
 * page back; nothing the app sends names the user, the session cookie does.
 */
export default function AuthGate({ children, navigate = navigateAway }: { children: ReactNode; navigate?: Navigate }) {
  const queryClient = useQueryClient();
  const [signedOut, setSignedOut] = useState(false);
  const me = useQuery({ queryKey: queryKeys.me, queryFn: getMe, retry: false, staleTime: Infinity });
  const invite = useSyncExternalStore(subscribeToInvitationLocation, invitationCode);
  const mobileFlow = useSyncExternalStore(subscribeToInvitationLocation, mobileSignInFlow);
  useEffect(() => {
    if (me.isSuccess) return onUnauthorized(() => setSignedOut(true));
  }, [me.isSuccess]);
  useEffect(() => {
    if (signedOut) queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== queryKeys.authConfig[0] });
  }, [signedOut, queryClient]);

  const unauthorized = signedOut || (me.error instanceof ApiError && me.error.status === 401);
  // The desktop intercepts this navigation because this gate can render after a 401 at any URL.
  const desktopSignIn = unauthorized && "__OWNBOT_DESKTOP__" in window;
  useEffect(() => {
    if (desktopSignIn) navigate("/sign-in");
  }, [desktopSignIn, navigate]);
  if (me.error instanceof ApiError && me.error.status === 403) return <AcceptInvitation key={invite} fromLink={invite} />;
  if (desktopSignIn) return <AuthScreen title="Opening OwnBot"><AuthStatus>Restoring your session…</AuthStatus></AuthScreen>;
  if (unauthorized) return <SignInPage invited={Boolean(invite)} navigate={navigate} />;
  if (me.isPending) return <AuthScreen title="Opening OwnBot"><AuthStatus>Checking your session…</AuthStatus></AuthScreen>;
  if (me.isError) return (
    <AuthScreen title="OwnBot is unavailable" motion="failed">
      <div className="space-y-3">
        <AuthNotice>OwnBot could not be reached.</AuthNotice>
        <Button type="button" size="lg" className="min-h-12 w-full rounded-xl" onClick={reloadPage}>Try again</Button>
      </div>
    </AuthScreen>
  );
  if (browserPath() === MOBILE_SIGN_IN_PAGE) return <MobileSignInApproval key={mobileFlow} flowId={mobileFlow} navigate={navigate} />;
  return <AuthenticatedAppFrame>{children}</AuthenticatedAppFrame>;
}

function MobileSignInApproval({ flowId, navigate }: { flowId?: string; navigate: Navigate }) {
  const request = useQuery({
    queryKey: ["mobileSignIn", flowId], queryFn: () => mobileSignInRequest(flowId!),
    enabled: Boolean(flowId), retry: false, gcTime: 0,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"expired" | "failed">();
  const [result, setResult] = useState<{ decision: "allow" | "cancel"; url: string }>();

  async function decide(decision: "allow" | "cancel") {
    if (!flowId || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const { code } = await decideMobileSignIn(flowId, decision);
      const url = `${MOBILE_SIGN_IN_RETURN}?code=${encodeURIComponent(code)}`;
      setResult({ decision, url });
      try { navigate(url); } catch { /* The return link also works with a direct click. */ }
    } catch (failure) {
      setError(failure instanceof ApiError && failure.status === 404 ? "expired" : "failed");
    } finally {
      setBusy(false);
    }
  }

  if (result) return (
    <AuthScreen title={result.decision === "allow" ? "Device approved" : "Sign-in cancelled"}>
      <a href={result.url} rel="noreferrer"
        className="flex min-h-12 items-center justify-center rounded-xl bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/80">
        Return to OwnBot
      </a>
    </AuthScreen>
  );
  const expired = !flowId || error === "expired" || (request.error instanceof ApiError && request.error.status === 404);
  return (
    <AuthScreen title="Allow this device?" motion={expired ? "failed" : "idle"}>
      {expired ? <AuthNotice>This request has expired or is no longer available. Start again in the OwnBot app.</AuthNotice>
        : request.isError ? <div className="space-y-3">
          <AuthNotice>Could not check this device request.</AuthNotice>
          <Button type="button" variant="outline" onClick={() => void request.refetch()}>Try again</Button>
        </div>
        : request.data ? <div className="space-y-4">
          <p className="text-center text-sm text-muted-foreground">
            Allow <bdi className="break-all font-semibold text-foreground">{request.data.name}</bdi> to sign in to this host.
          </p>
          {error === "failed" && <AuthNotice>Could not finish this request. Try again.</AuthNotice>}
          <div className="grid grid-cols-2 gap-3">
            <Button type="button" variant="outline" disabled={busy} onClick={() => void decide("cancel")}>Cancel</Button>
            <Button type="button" disabled={busy} onClick={() => void decide("allow")}>Allow</Button>
          </div>
        </div>
        : <AuthStatus>Checking this device request…</AuthStatus>}
    </AuthScreen>
  );
}

function SignInPage({ invited, navigate }: { invited: boolean; navigate: Navigate }) {
  const config = useQuery({ queryKey: queryKeys.authConfig, queryFn: getAuthConfig, retry: false });
  const [busy, setBusy] = useState<AuthProviderId | null>(null);
  const [failed, setFailed] = useState(false);
  const { error } = signInLocation();
  const signIn = async (provider: AuthProviderId) => {
    setBusy(provider);
    setFailed(false);
    try {
      await startSignIn(provider, signInLocation().returnTo, navigate);
    } catch {
      setFailed(true);
      setBusy(null);
    }
  };
  const providers = config.data?.mode === "providers" ? config.data.providers : [];
  const notice = failed ? "The sign-in could not start. Try again."
    : error === HOST_INVITATION_REQUIRED ? "This account needs an invitation. Open your invite link or ask the host owner for one."
    : error !== null ? "That sign-in was not accepted. Check that you used the correct account."
    : null;
  const noProviders = config.isSuccess && providers.length === 0;
  const configLoading = config.isPending || (config.isError && config.isFetching);
  const motion = busy !== null ? "waiting" : notice || noProviders || (config.isError && !configLoading) ? "failed" : "idle";

  return (
    <AuthScreen
      title={invited ? "Join this OwnBot host" : "Sign in to OwnBot"}
      description={invited ? "Sign in with the email address that received the invitation." : undefined}
      footer={!invited && <p>New here? Ask the host owner for an invitation.</p>}
      motion={motion}
    >
      <div className="grid gap-3">
        {notice && <AuthNotice>{notice}</AuthNotice>}
        {configLoading && <AuthStatus>Loading sign-in options…</AuthStatus>}
        {config.isError && <>
          <AuthNotice>Could not load sign-in options.</AuthNotice>
          <Button type="button" size="lg" variant="outline" className="min-h-12 rounded-xl" disabled={config.isFetching} onClick={() => void config.refetch()}>Try again</Button>
        </>}
        {noProviders && <AuthNotice>This host has no sign-in provider configured.</AuthNotice>}
        {providers.map(({ id, name }) => {
          const ProviderIcon = providerIcons[id];
          return (
            <Button key={id} type="button" size="lg" variant="outline" disabled={busy !== null} aria-busy={busy === id}
              className="grid h-auto min-h-12 grid-cols-[auto_minmax(0,1fr)_auto] gap-3 rounded-xl bg-card px-3.5 py-2.5 text-left whitespace-normal"
              onClick={() => void signIn(id)}>
              <ProviderIcon aria-hidden="true" className="size-5" />
              <span className="wrap-anywhere">{busy === id ? "Redirecting…" : `Continue with ${name}`}</span>
              {busy === id ? <IconLoader2 aria-hidden="true" className="motion-safe:animate-spin" /> : <IconArrowUpRight aria-hidden="true" className="text-muted-foreground" />}
            </Button>
          );
        })}
      </div>
      <p role="status" className="sr-only">{busy !== null && "Redirecting to your sign-in provider…"}</p>
    </AuthScreen>
  );
}

function AcceptInvitation({ fromLink }: { fromLink: string }) {
  const [code, setCode] = useState(fromLink);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function accept() {
    if (pending) return;
    const invitation = HostInviteCodeSchema.safeParse({ code: code.trim() });
    if (!invitation.success) {
      setError("Enter the invitation code from your invite link.");
      return;
    }
    setPending(true);
    setError(null);
    try {
      await acceptInvitation(invitation.data.code);
      replaceBrowserLocation(browserPath() === MOBILE_SIGN_IN_PAGE ? signInLocation().returnTo : paths.root);
    } catch (failure) {
      setError(failure instanceof ApiError && failure.status === 404
        ? "This invitation is unavailable for your account. Check your email address or ask the host owner for a new link."
        : "Could not join this host. Try again.");
      setPending(false);
    }
  }
  return (
    <AuthScreen title="Accept invitation" description="Join this OwnBot host with your signed-in account." motion={pending ? "waiting" : error ? "failed" : "idle"}>
      <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); void accept(); }}>
        {(!fromLink || error) && <label className="grid gap-2 text-sm font-medium">Invitation code
          <Input className="h-11 rounded-xl px-3.5 font-mono" value={code} onChange={(event) => setCode(event.target.value)}
            autoComplete="off" autoCapitalize="none" spellCheck={false} required />
        </label>}
        {error && <AuthNotice>{error}</AuthNotice>}
        <Button type="submit" size="lg" className="min-h-12 rounded-xl" disabled={pending} aria-busy={pending}>
          {pending ? <IconLoader2 aria-hidden="true" className="motion-safe:animate-spin" /> : <IconMailForward aria-hidden="true" />}
          {pending ? "Joining…" : "Join host"}
        </Button>
      </form>
      <p role="status" className="sr-only">{pending && "Joining this host…"}</p>
    </AuthScreen>
  );
}
