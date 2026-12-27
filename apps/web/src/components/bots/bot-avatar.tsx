import { useEffect, useId, useLayoutEffect, useRef, type ComponentProps } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { resolveAvatar } from "@ownbot/contracts";
import type { BotRecord } from "../../api/bots";
import { pushCue, sample, type AvatarSpec, type Cue } from "../../lib/avatar/engine/engine";
import { clock, register } from "../../lib/avatar/engine/loop";
import { hash01 } from "../../lib/avatar/engine/math";
import type { AvatarState } from "../../lib/avatar/engine/motions";
import { avatarSpec } from "../../lib/avatar/engine/parts";
import { AvatarView } from "../../lib/avatar/engine/view";
import type { AvatarMotionId } from "../../lib/avatar/avatar-motion";
import { cn } from "../../lib/utils";
import { useMediaQuery } from "../../hooks/use-media-query";

const avatarVariants = cva("avatar relative inline-block shrink-0 select-none", {
  variants: {
    size: {
      sm: "size-10",
      md: "size-12",
      tile: "size-14",
      lg: "size-20",
      xl: "size-56",
    },
  },
  defaultVariants: { size: "md" },
});

interface AvatarProps
  extends Omit<ComponentProps<"span">, "children">,
    Pick<VariantProps<typeof avatarVariants>, "size"> {
  /** What is drawn: the stored avatar (or the one derived from the id) in the bot's colour. */
  bot: Pick<BotRecord, "id" | "color" | "avatar">;
  /** The motion that plays; see lib/avatar-motion.ts. */
  motion?: AvatarMotionId;
  /** Draw a still frame when another avatar is showing the active run. */
  still?: boolean;
  /**
   * The bot waits for input. Defaults to true for the Waiting motion.
   */
  waiting?: boolean;
  /** Wiggles once: a new message arrived for this bot while it is not open. */
  wiggle?: boolean;
  /** Studio previews: a one-shot motion (Done, Hatch, New message) plays again and again. */
  replay?: boolean;
}

/** Looping motions start at a point of their loop picked from the bot id, so a page of avatars does not move in lockstep. */
const phaseOf = (botId: string) => hash01(Number.parseInt(botId.replaceAll("-", "").slice(0, 8), 16) || 0) * 10;

/**
 * The bot's avatar: a body in the bot's colour with eyes and an accessory, drawn as SVG by the
 * avatar engine (lib/avatar-engine). The drawing is decorative (aria-hidden): the bot's name is
 * always written next to it. Waiting for input is announced where the avatar is exposed.
 *
 * The SVG is built once; one shared animation loop samples the engine and writes attributes on
 * every frame, only while the avatar is on screen and the tab is visible. A state change blends
 * into the new motion. Under prefers-reduced-motion nothing loops: one still frame of the state is
 * drawn, and drawn again only when the state or the look changes.
 */
export function Avatar({ bot, size, motion = "idle", waiting = motion === "waiting", wiggle = false, replay = false, still = false, className, ...props }: AvatarProps) {
  const id = `avatar-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const host = useRef<HTMLSpanElement>(null);
  const view = useRef<AvatarView | null>(null);
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const staticAvatar = reduced || still;
  const showWiggle = wiggle && motion !== "waiting" && motion !== "hatch" && motion !== "failed" && motion !== "rate-limited";
  const state: AvatarState = showWiggle ? "new-message" : motion;
  const { shape, face, accessory } = avatarSpec(resolveAvatar(bot));
  const phase = phaseOf(bot.id);

  // What the loop reads on every frame; written by the effects below, never read during render.
  const live = useRef<{ spec: AvatarSpec; track: Cue[]; phase: number; replay: boolean } | null>(null);

  useLayoutEffect(() => {
    const created = new AvatarView(host.current!, id);
    view.current = created;
    return () => {
      created.destroy();
      view.current = null;
      live.current = null;
    };
  }, [id]);

  // Every change of state or look is drawn before the browser paints, motion or not.
  useLayoutEffect(() => {
    const spec = { shape, face, accessory };
    view.current!.setLook(spec, bot.color);
    const now = clock();
    const current = live.current;
    const track = !current ? [{ state, at: now }] : current.track.at(-1)!.state === state ? current.track : pushCue(current.track, { state, at: now });
    live.current = { spec, track, phase, replay };
    view.current!.draw(sample(spec, track, now, { phase, replay, still: staticAvatar }));
  }, [id, state, shape, face, accessory, bot.color, phase, replay, staticAvatar]);

  useEffect(() => {
    if (staticAvatar) return;
    return register({
      el: host.current!,
      draw: (t) => {
        const current = live.current;
        if (current && view.current) view.current.draw(sample(current.spec, current.track, t, { phase: current.phase, replay: current.replay }));
      },
    });
  }, [staticAvatar]);

  return (
    <span data-motion={motion} data-waiting={waiting} data-static={staticAvatar || undefined} className={cn(avatarVariants({ size }), className)} {...props}>
      {waiting && <span role="img" aria-label="Waiting for your input" className="sr-only" />}
      <span
        ref={host}
        aria-hidden="true"
        className={cn("block size-full", !still && "transition-transform duration-250 ease-out motion-safe:group-hover/row:-translate-y-[3px] motion-safe:group-hover/row:-rotate-4 motion-safe:hover:-translate-y-[3px] motion-safe:hover:-rotate-4")}
      />
    </span>
  );
}
