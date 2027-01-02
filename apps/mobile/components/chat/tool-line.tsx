// Adapted from OpenBot ToolLine (MIT, Copyright (c) 2026 CopilotKit).
import { toolLineLabel, type ToolIcon } from "@ownbot/client-core";
import { useCallback, useContext, useEffect, useState, type ComponentRef, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { Text } from "../shared/text";
import Animated, { cancelAnimation, Easing, useAnimatedProps, useSharedValue, withRepeat, withTiming } from "react-native-reanimated";
import Svg, { Defs, LinearGradient, Mask, Rect, Stop, Text as SvgText } from "react-native-svg";
import { ToolViewport } from "../../lib/chat/tool-visibility";
import { useTheme } from "../../lib/appearance/theme";
import { Icon } from "../shared/icon";
import { ToolAppLogo } from "./tool-app-logo";

const MovingRect = Animated.createAnimatedComponent(Rect);

export function ShimmerText({ label }: { label: string }) {
  const { secondary } = useTheme();
  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(0);
  const progress = useSharedValue(0);
  useEffect(() => {
    progress.value = 0;
    if (width > 0) progress.value = withRepeat(withTiming(1, { duration: 1600, easing: Easing.linear }), -1);
    return () => cancelAnimation(progress);
  }, [progress, width]);
  const animated = useAnimatedProps(() => ({ x: (progress.value * 1.5 - 0.25) * width }));
  const ready = width > 0 && height > 0;

  return <View className="min-w-0 shrink self-start" onLayout={({ nativeEvent: { layout } }) => {
    setWidth(layout.width);
    setHeight(layout.height);
  }}>
    <Text numberOfLines={1} className="text-sm text-muted-foreground" style={ready ? { opacity: 0 } : undefined}>{label}</Text>
    {ready && <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" className="absolute inset-0">
      <Svg width={width} height={height}>
        <Defs>
          <Mask id="label">
            <SvgText x={0} y={height / 2} alignmentBaseline="central" fontSize={height * 0.7} fill="white">{label}</SvgText>
          </Mask>
          <LinearGradient id="sweep">
            <Stop offset={0} stopColor={secondary} stopOpacity={0} />
            <Stop offset={0.5} stopColor={secondary} stopOpacity={0.75} />
            <Stop offset={1} stopColor={secondary} stopOpacity={0} />
          </LinearGradient>
        </Defs>
        <SvgText x={0} y={height / 2} alignmentBaseline="central" fontSize={height * 0.7} opacity={0.6} fill={secondary}>{label}</SvgText>
        <MovingRect animatedProps={animated} width={width / 2} height={height} fill="url(#sweep)" mask="url(#label)" />
      </Svg>
    </View>}
  </View>;
}

export function ToolLine({ label, detail, icon, logo, running, refused, failed, reduceMotion, reveal, children, testID, runningToolIds }: {
  label: string;
  detail?: string | undefined;
  icon: ToolIcon;
  logo?: string | null | undefined;
  running?: boolean | undefined;
  refused?: boolean | undefined;
  failed?: boolean | undefined;
  reveal?: boolean | undefined;
  reduceMotion: boolean;
  children?: ReactNode;
  testID?: string | undefined;
  runningToolIds?: readonly string[] | undefined;
}) {
  const viewport = useContext(ToolViewport);
  const ids = running ? runningToolIds?.join(" ") : undefined;
  const watchLabel = useCallback((view: ComponentRef<typeof View> | null) => {
    if (view && ids) return viewport?.register(view, ids);
  }, [ids, viewport]);
  const [open, setOpen] = useState(false);
  useEffect(() => { if (reveal) setOpen(true); }, [reveal]);
  const tone = refused ? "text-destructive" : failed ? "text-amber-600 dark:text-amber-500" : "text-muted-foreground";
  const title = toolLineLabel(label, { refused, failed });
  const labelWidth = detail ? "max-w-[70%]" : "flex-1";
  const fallback = <Icon name={icon === "device-desktop" ? "computer" : icon} size={16} className={tone} />;
  const line = <>
    {logo ? <ToolAppLogo uri={logo} fallback={fallback} /> : fallback}
    <View ref={ids ? watchLabel : undefined} collapsable={ids ? false : undefined} onLayout={ids ? viewport?.measure : undefined}
      className={`min-w-0 ${labelWidth}`}>
      {running && !reduceMotion ? <ShimmerText label={title} /> : <Text numberOfLines={1} className={`text-sm ${tone}`}>{title}</Text>}
    </View>
    {detail && <Text numberOfLines={1} className={`min-w-0 shrink text-sm opacity-70 ${tone}`}>{detail}</Text>}
  </>;
  if (!children) return <View testID={testID} className="my-1 flex-row items-center gap-1.5">{line}</View>;
  return <View>
    <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={[title, detail].filter(Boolean).join(" ")}
      accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} hitSlop={5}
      className="my-1 flex-row items-center gap-1.5 active:opacity-70">
      <Text accessible={false} className="text-xs text-muted-foreground">{open ? "▾" : "▸"}</Text>
      {line}
    </Pressable>
    {open && <View className="ml-2 mt-1 gap-2 border-l border-border pl-3">{children}</View>}
  </View>;
}
