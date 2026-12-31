import { IconAlertCircle, IconArrowUpRight, IconCheck, IconCopy } from "@tabler/icons-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AuthHeading, AuthScreen, BrandAvatar } from "../app/auth-screen";
import { Button } from "../components/ui/button";
import { Switch } from "../components/ui/switch";
import { useMediaQuery } from "../hooks/use-media-query";
import { ONE_SHOT_MS } from "@ownbot/client-core";
import type { AvatarMotionId } from "../lib/avatar/avatar-motion";
import { cn } from "../lib/utils";
import type { DesktopBridge, DesktopDetails } from "./bridge";
import { errorMessage, ServerForm } from "./server-form";

const TRANSITION_MS = 200;
const RETRY_DELAY_MS = 2_000;
const MAX_RETRY_DELAY_MS = 30_000;

function screen(details: DesktopDetails | undefined) {
  if (details?.about) return "about";
  if (details?.phase === "switching") return "loading";
  if (details && !details.serverOrigin && details.phase === "signIn") return "choose";
  if (!details || details.phase === "ready" || details.phase === "open") return "loading";
  return details.phase;
}

function useDocumentVisible() {
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

function useDesktopDetails(bridge: DesktopBridge, fail: (error: string) => void) {
  const [details, setDetails] = useState<DesktopDetails>();
  const [intro, setIntro] = useState(false);
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    let first = true;
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      void bridge.details().then((details) => {
        if (disposed || revision !== request) return;
        setDetails(details);
        if (first && screen(details) === "choose") setIntro(true);
        first = false;
      }).catch((error: unknown) => {
        if (!disposed && revision === request) fail(errorMessage(error));
      });
    };
    // Register before reading a snapshot so an early native transition cannot be lost.
    void bridge.subscribe(refresh).then((stop) => {
      if (disposed) stop();
      else {
        unlisten = stop;
        refresh();
      }
    }).catch((error: unknown) => {
      if (!disposed) fail(errorMessage(error));
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [bridge, fail]);

  useEffect(() => {
    if (!intro) return;
    const finish = () => setIntro(false);
    const timer = window.setTimeout(finish, ONE_SHOT_MS.hatch);
    document.addEventListener("click", finish, { capture: true, once: true });
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("click", finish, true);
    };
  }, [intro]);
  return { details, intro };
}

function useOfflineRetry(bridge: DesktopBridge, details: DesktopDetails | undefined, visible: boolean, failed: (error: string) => void) {
  const delay = useRef(RETRY_DELAY_MS);
  const phase = details?.phase;
  const origin = details?.serverOrigin;
  useEffect(() => {
    delay.current = RETRY_DELAY_MS;
  }, [origin]);
  useEffect(() => {
    if (phase !== "offline" || details?.about || !visible) return;
    let timer: number;
    const retry = () => {
      timer = window.setTimeout(() => {
        if (document.hidden) return;
        delay.current = Math.min(delay.current * 2, MAX_RETRY_DELAY_MS);
        void bridge.retryLoad(true).catch((error: unknown) => failed(errorMessage(error)));
        retry();
      }, delay.current);
    };
    retry();
    return () => window.clearTimeout(timer);
  }, [bridge, details?.about, failed, origin, phase, visible]);
}

export function DesktopApp({ bridge }: { bridge: DesktopBridge }) {
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const documentVisible = useDocumentVisible();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [formMotion, setFormMotion] = useState<AvatarMotionId>("idle");
  const { details, intro } = useDesktopDetails(bridge, setError);
  const step = screen(details);
  const visible = documentVisible && (details?.visible ?? true);
  const phase = details?.phase;
  useOfflineRetry(bridge, details, visible, setError);

  useEffect(() => {
    setError("");
    if (step !== "choose") setFormMotion("idle");
  }, [step]);

  const handoff = phase === "ready" && step === "loading";
  useEffect(() => {
    if (!handoff || !visible) return;
    const timer = window.setTimeout(() => {
      void bridge.openServer().catch((error: unknown) => setError(errorMessage(error)));
    }, reduced ? 0 : TRANSITION_MS);
    return () => window.clearTimeout(timer);
  }, [bridge, handoff, reduced, visible]);

  async function perform(label: string, action: () => Promise<void>) {
    if (busy) return;
    setBusy(label);
    setError("");
    try {
      await action();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy("");
    }
  }

  function action(label: string, run: () => Promise<void>, variant: "default" | "outline" | "link" = "default") {
    const pending = busy === label;
    return (
      <Button type="button" variant={variant} disabled={Boolean(busy)} aria-busy={pending}
        onClick={() => void perform(label, run)}>
        {pending ? `${label}…` : label}
      </Button>
    );
  }

  if (!details && !error) return null;

  const opening = step === "loading" || step === "working";
  const hatching = intro && step === "choose" && !reduced;
  let avatar: AvatarMotionId = "idle";
  let title: string;
  let description: string | undefined;
  let content: ReactNode = null;
  switch (step) {
    case "choose":
      title = "Choose server";
      description = "Connect to the OwnBot server you want to use.";
      avatar = hatching ? "hatch" : formMotion;
      content = <ServerForm bridge={bridge} setMotion={setFormMotion} />;
      break;
    case "about":
      title = "About OwnBot";
      description = `Version ${details!.version}`;
      content = <About details={details!} busy={busy} perform={perform} setUpdateChecks={bridge.setUpdateChecks}
        release={action(details!.update ? `View ${details!.update.tag}` : "Release page", bridge.openRelease, "link")}
        close={action("Back", bridge.closeAbout, "outline")} />;
      break;
    case "signIn":
    case "failed":
    case "signedOut":
      title = step === "signedOut" ? "Signed out" : step === "failed" ? "Could not sign in" : "Sign in";
      description = details?.sessionStatus;
      avatar = step === "signedOut" ? "asleep" : step === "failed" ? "failed" : "idle";
      content = <div className="text-center">{action(step === "failed" ? "Try again" : "Sign in", bridge.startSignIn)}</div>;
      break;
    case "waiting":
      title = "Finish signing in in your browser";
      description = "Approve this device within 5 minutes.";
      avatar = "waiting";
      content = <div className="text-center">{action("Cancel", bridge.cancelSignIn, "link")}</div>;
      break;
    case "paired":
      title = "Signed in";
      description = details?.sessionStatus;
      avatar = "done";
      break;
    case "updateRequired":
    case "offline":
      title = step === "updateRequired" ? "This server needs an update" : "Server unavailable";
      description = details?.sessionStatus;
      avatar = "failed";
      content = <div className="flex flex-wrap justify-center gap-2">
        {action("Retry", () => bridge.retryLoad(false))}
        {action("Change server", bridge.changeServer, "outline")}
      </div>;
      break;
    default:
      title = step === "working" ? "Sign in" : "Opening OwnBot";
      description = phase === "open" ? "Opening OwnBot…" : details?.sessionStatus ?? "Preparing the desktop window…";
      avatar = "waiting";
  }

  if (error) avatar = "failed";
  const body = (
    <>
      <div className="desktop-heading text-center" aria-live="polite">
        <AuthHeading title={title} description={description} />
      </div>
      {(content || error) && <div className="desktop-controls mt-6 space-y-3">
        {content}
        {error && <p role="alert" className="flex items-start gap-2 rounded-xl border border-destructive/25 p-3 text-sm text-destructive">
          <IconAlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />{error}
        </p>}
      </div>}
    </>
  );

  const brand = (
    <BrandAvatar motion={avatar} compact={opening || step === "about"}>
      <span aria-hidden="true" className="desktop-aura" data-pulse={opening} data-paused={!visible} />
    </BrandAvatar>
  );

  return (
    <AuthScreen className={cn("desktop-screen", (handoff || phase === "open" && step === "loading") && visible && "desktop-handoff")}
      brand={<motion.div layout={!reduced} layoutDependency={step} className="mx-auto w-fit"
          transition={{ duration: reduced ? 0 : TRANSITION_MS / 1000 }} data-motion-enabled={!reduced}>
          {brand}
        </motion.div>}>
      {reduced ? <div key={step}>{body}</div> : (
        <AnimatePresence initial={false} mode="wait">
          <motion.div key={step} data-intro={hatching}
            initial={hatching ? false : { opacity: 0, y: 5 }}
            animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -5 }}
            transition={{ duration: TRANSITION_MS / 1000, ease: "easeOut" }}>
            {body}
          </motion.div>
        </AnimatePresence>
      )}
    </AuthScreen>
  );
}

function About({ details, busy, perform, setUpdateChecks, release, close }: {
  details: DesktopDetails;
  busy: string;
  perform: (label: string, run: () => Promise<void>) => Promise<void>;
  setUpdateChecks: DesktopBridge["setUpdateChecks"];
  release: ReactNode;
  close: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-4 text-sm">
      {details.serverOrigin && <div className="flex items-center justify-between gap-2 rounded-lg border p-2">
        <span className="min-w-0 wrap-anywhere">{details.serverOrigin}</span>
        <Button type="button" variant="ghost" size="icon" aria-label={copied ? "Address copied" : "Copy server address"}
          disabled={Boolean(busy)} onClick={() => void perform("copy", async () => {
            await navigator.clipboard.writeText(details.serverOrigin!);
            setCopied(true);
          })}>
          {copied ? <IconCheck aria-hidden="true" /> : <IconCopy aria-hidden="true" />}
        </Button>
        <span className="sr-only" role="status">{copied ? "Server address copied." : ""}</span>
      </div>}
      <p className="text-muted-foreground" role="status">{details.update ? "A desktop update is available." : details.updateStatus}</p>
      <div className="flex items-center gap-1">{release}<IconArrowUpRight aria-hidden="true" className="size-4 text-muted-foreground" /></div>
      <div className="flex items-center justify-between gap-3">
        <span aria-hidden="true">Check for updates automatically</span>
        <Switch label="Check for updates automatically" checked={details.updateChecks} disabled={Boolean(busy)}
          onChange={(enabled) => void perform("updates", () => setUpdateChecks(enabled))} />
      </div>
      <div className="flex justify-end">{close}</div>
    </div>
  );
}
