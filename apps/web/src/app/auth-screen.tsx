import { type ComponentProps, type ReactNode, useEffect, useState } from "react";
import { Avatar } from "../components/bots/bot-avatar";
import { ONE_SHOT_MS } from "@ownbot/client-core";
import type { AvatarMotionId } from "../lib/avatar/avatar-motion";
import { cn } from "../lib/utils";

const brandAvatar = {
  id: "ownbot-brand",
  color: "#3aa3c4",
  avatar: { seed: null, shape: "gem", face: "bead", accessory: "antenna" },
} satisfies ComponentProps<typeof Avatar>["bot"];

export function BrandAvatar({ motion, compact = false, children }: {
  motion: AvatarMotionId; compact?: boolean; children?: ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-col items-center gap-1">
      <div className={cn("relative grid place-items-center rounded-full bg-linear-to-b from-muted to-card", compact ? "size-20" : "size-24")}>
        {children}
        <Avatar aria-hidden="true" bot={brandAvatar} size={compact ? "tile" : "lg"}
          motion={motion} waiting={false} className="pointer-events-none" />
      </div>
      <span className="text-xl font-bold tracking-tight">OwnBot</span>
    </div>
  );
}

export function AuthHeading({ title, description }: { title: string; description?: string }) {
  return (
    <>
      <h1 id="auth-title" className="text-2xl font-semibold tracking-tight text-balance sm:text-3xl">{title}</h1>
      {description && <p className="mx-auto mt-2 max-w-64 text-sm leading-relaxed text-pretty text-muted-foreground">{description}</p>}
    </>
  );
}

type AuthMotion = Extract<AvatarMotionId, "idle" | "waiting" | "failed">;

export function AuthScreen({ title, description, children, footer, motion = "idle", brand, className }: {
  title?: string; description?: string; children: ReactNode; footer?: ReactNode; motion?: AuthMotion;
  brand?: ReactNode; className?: string;
}) {
  const [hatching, setHatching] = useState(brand === undefined && motion === "idle");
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
    <main className={cn("grid min-h-dvh place-items-center bg-background bg-[radial-gradient(ellipse_at_50%_0%,var(--muted),transparent_65%)] px-4 py-6 sm:py-10", className)}>
      <section aria-labelledby="auth-title" className="w-full max-w-[27rem] rounded-3xl border border-border bg-card px-5 py-7 text-card-foreground shadow-xl shadow-black/5 sm:px-9 sm:py-8 dark:shadow-black/20">
        <header className="text-center">
          {brand ?? <BrandAvatar motion={motion === "idle" && hatching ? "hatch" : motion} />}
          {title && <AuthHeading title={title} description={description} />}
        </header>
        <div className={cn(title && "mt-6", "motion-reduce:[&_button]:translate-none! motion-reduce:[&_button]:transition-none")}>
          {children}
        </div>
        {footer && <footer className="mt-6 border-t border-border pt-4 text-center text-sm leading-relaxed text-pretty text-muted-foreground">{footer}</footer>}
      </section>
    </main>
  );
}

