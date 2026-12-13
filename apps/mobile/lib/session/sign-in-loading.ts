import type { LoadingMotion } from "../avatar/loading-motion";

type SignInLoading = { motion: LoadingMotion; label?: string; announcement?: string };

export function signInLoading({ manual, working, pending, busy, failed }: {
  manual: boolean; working: boolean; pending: boolean; busy: boolean; failed: boolean;
}): SignInLoading {
  if (working) return { motion: "done", announcement: "Signing in" };
  if (!manual && busy) return { motion: pending ? "done" : "waiting",
    label: pending ? "Finishing sign-in…" : "Signing in", announcement: "Signing in" };
  if (failed) return { motion: "failed" };
  if (!manual && pending) return { motion: "waiting", label: "Approve this device in your browser to continue." };
  return { motion: "idle" };
}
