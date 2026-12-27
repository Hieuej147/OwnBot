import { createContext, useCallback, useLayoutEffect, useRef, useState, type ComponentRef } from "react";
import type { View } from "react-native";

type NativeView = ComponentRef<typeof View>;

export const ToolViewport = createContext<{
  register: (view: NativeView, ids: string) => () => void;
  measure: () => void;
} | null>(null);

/** Check the running label itself, since its message row can be taller than the viewport. */
export function useToolVisibility(toolCallId: string | undefined) {
  const container = useRef<NativeView>(null);
  const labels = useRef(new Map<NativeView, string>());
  const active = useRef(toolCallId);
  const frame = useRef<number | undefined>(undefined);
  const measurement = useRef(0);
  const [visibleTool, setVisibleTool] = useState<string>();

  const measure = useCallback(() => {
    if (!active.current || frame.current !== undefined) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      const version = ++measurement.current;
      const id = active.current;
      if (!id) return;
      const matches = [...labels.current].filter(([, ids]) => ids.split(" ").includes(id));
      if (!matches.length) {
        setVisibleTool(undefined);
        return;
      }
      container.current?.measureInWindow((_x, top, _width, height) => {
        if (measurement.current !== version) return;
        let remaining = matches.length;
        let visible = false;
        for (const [view] of matches) {
          view.measureInWindow((_left, y, width, labelHeight) => {
            if (measurement.current !== version) return;
            visible ||= labels.current.has(view) && width > 0 && labelHeight > 0 && y < top + height && y + labelHeight > top;
            if (--remaining === 0) setVisibleTool(visible ? id : undefined);
          });
        }
      });
    });
  }, []);

  const register = useCallback((view: NativeView, ids: string) => {
    labels.current.set(view, ids);
    measure();
    return () => {
      labels.current.delete(view);
      measure();
    };
  }, [measure]);

  useLayoutEffect(() => {
    active.current = toolCallId;
    setVisibleTool(undefined);
    measure();
    return () => {
      active.current = undefined;
      measurement.current++;
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
      frame.current = undefined;
    };
  }, [measure, toolCallId]);
  return { container, measure, register, toolInView: !!toolCallId && visibleTool === toolCallId };
}
