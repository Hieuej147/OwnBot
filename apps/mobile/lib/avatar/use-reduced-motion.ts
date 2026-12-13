import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

export function useReducedMotion(enabled = true) {
  const [reduced, setReduced] = useState(true);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    let changed = false;
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", (value) => {
      changed = true;
      setReduced(value);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then((value) => {
      if (current && !changed) setReduced(value);
    }).catch(() => undefined);
    return () => { current = false; subscription.remove(); };
  }, [enabled]);
  return reduced;
}
