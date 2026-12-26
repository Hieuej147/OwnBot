// Adapted from OpenBot chat-transcript.tsx and motion.ts (MIT, Copyright (c) 2026 CopilotKit).
import { motion, useReducedMotion } from "motion/react";
import type { ReactNode } from "react";

const FIRST_PAINT_STAGGER_COUNT = 12;
const FIRST_PAINT_STAGGER_SECONDS = 0.04;

export function createFirstPaintDelays() {
  const decided = new Map<string, number>();
  let settled = false;
  return {
    settle() { settled = true; },
    delayFor(id: string, index: number, total: number) {
      const known = decided.get(id);
      if (known !== undefined) return known;
      const place = index - Math.max(0, total - FIRST_PAINT_STAGGER_COUNT);
      const delay = settled || place < 0 ? 0 : place * FIRST_PAINT_STAGGER_SECONDS;
      decided.set(id, delay);
      return delay;
    },
  };
}

/** Stable trace row keys keep the entrance from replaying as the tool streams. */
export function Arriving({ children, delay = 0 }: { children: ReactNode; delay?: number }) {
  const reduced = useReducedMotion();
  return <motion.div
    data-slot="trace-arriving"
    className="flex w-full min-w-0 flex-col empty:hidden"
    initial={{ opacity: 0, transform: reduced ? "none" : "translateY(8px)" }}
    animate={{ opacity: 1, transform: reduced ? "none" : "translateY(0px)" }}
    transition={{ delay: reduced ? 0 : delay, duration: 0.2, ease: [0.23, 1, 0.32, 1] }}
  >{children}</motion.div>;
}
