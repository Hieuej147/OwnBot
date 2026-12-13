import { useIsFocused } from "expo-router";
import { useEffect, useRef } from "react";
import { AccessibilityInfo } from "react-native";
import { useReducedMotion } from "../avatar/use-reduced-motion";
import { useAuth } from "../session/session-root";

export function useLoadingStatus(label?: string) {
  const focused = useIsFocused();
  const { foreground } = useAuth();
  const visible = focused && !!foreground && !foreground.aborted;
  const reduced = useReducedMotion();
  const announced = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!label) { announced.current = undefined; return; }
    if (!visible || announced.current === label) return;
    const frame = requestAnimationFrame(() => {
      if (foreground?.aborted) return;
      AccessibilityInfo.announceForAccessibility(label);
      announced.current = label;
    });
    return () => cancelAnimationFrame(frame);
  }, [foreground, label, visible]);
  return visible && !reduced;
}
