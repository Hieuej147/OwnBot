import { useLayoutEffect, useState, type ReactNode } from "react";
import { Animated, Easing, View } from "react-native";
import { useLoadingStatus } from "../../lib/appearance/use-loading-status";

function Block({ className }: { className: string }) {
  return <View className={`bg-skeleton ${className}`} />;
}

function repeat(count: number, render: (index: number) => ReactNode) {
  return Array.from({ length: count }, (_, index) => render(index));
}

function Messages({ group = false }: { group?: boolean }) {
  return <View className="gap-5">
    <Block className="h-10 w-2/5 self-end rounded-2xl" />
    {group ? <View className="flex-row gap-2.5">
      <Block className="size-8 rounded-full" />
      <View className="flex-1 gap-2 pt-1">
        <Block className="h-3.5 w-1/4 rounded-sm" />
        <Block className="h-3.5 w-4/5 rounded-sm" />
        <Block className="h-3.5 w-3/5 rounded-sm" />
      </View>
    </View> : <Block className="h-20 w-4/5 rounded-2xl" />}
    <Block className="h-12 w-3/5 self-end rounded-2xl" />
  </View>;
}

function Rows({ kind, count }: { kind: "chats" | "bots" | "members" | "files" | "list" | "runs"; count: number }) {
  return <>{repeat(count, (index) => <View key={index} className="flex-row items-center gap-3 py-2">
    {kind !== "runs" && <Block className={kind === "chats" || kind === "bots" ? "size-13 rounded-full"
      : kind === "members" ? "size-10 rounded-full" : "size-5 rounded-sm"} />}
    <View className="flex-1 gap-2">
      <Block className={index % 2 ? "h-4 w-2/5 rounded-sm" : "h-4 w-3/5 rounded-sm"} />
      {kind !== "bots" && kind !== "members" && kind !== "files" && <Block className="h-3 w-1/4 rounded-sm" />}
    </View>
    {kind !== "runs" && <Block className={kind === "chats" || kind === "files" ? "h-3 w-10 rounded-sm" : "size-4 rounded-sm"} />}
  </View>)}</>;
}

function RoutineCard() {
  return <View className="flex-row items-center gap-3 rounded-xl bg-card px-4 py-3">
    <View className="flex-1 gap-2">
      <Block className="h-4 w-3/5 rounded-sm" />
      <Block className="h-3 w-4/5 rounded-sm" />
      <Block className="h-3 w-2/5 rounded-sm" />
    </View>
    <Block className="h-6 w-11 rounded-full" />
  </View>;
}

const layouts = {
  chats: <Rows kind="chats" count={5} />,
  messages: <Messages />,
  groupMessages: <Messages group />,
  group: <>
    <Messages group />
    <Block className="mt-5 h-12 w-full rounded-2xl" />
  </>,
  bots: <Rows kind="bots" count={4} />,
  members: <Rows kind="members" count={3} />,
  bot: <>
    <View className="items-center gap-2 py-3">
      <Block className="size-18 rounded-full" />
      <Block className="h-5 w-1/3 rounded-sm" />
      <Block className="h-3 w-1/2 rounded-sm" />
    </View>
    <Rows kind="list" count={3} />
  </>,
  routines: <View className="gap-3">{repeat(3, (index) => <RoutineCard key={index} />)}</View>,
  routine: <View className="gap-4">
    <RoutineCard />
    <Block className="h-4 w-4/5 rounded-sm" />
    <Block className="h-12 w-full rounded-lg" />
  </View>,
  runs: <Rows kind="runs" count={3} />,
  files: <Rows kind="files" count={5} />,
  activity: <View className="gap-3">{repeat(3, (index) => <View key={index} className="gap-2 rounded-xl bg-card p-3">
    <View className="flex-row items-center justify-between">
      <Block className="h-4 w-1/4 rounded-sm" />
      <Block className="h-3 w-1/3 rounded-sm" />
    </View>
    <Block className="h-4 w-3/5 rounded-sm" />
    <Block className="h-9 w-full rounded-lg" />
  </View>)}</View>,
  list: <Rows kind="list" count={4} />,
};

export function Skeleton({ label, layout, className }: {
  label: string; layout: keyof typeof layouts; className?: string;
}) {
  const animate = useLoadingStatus(label);
  const [pulse] = useState(() => new Animated.Value(0));
  useLayoutEffect(() => {
    if (!animate) return;
    const animation = Animated.loop(Animated.timing(pulse, {
      toValue: 1, duration: 1500, easing: Easing.inOut(Easing.sin), useNativeDriver: true, isInteraction: false,
    }));
    animation.start();
    return () => { animation.stop(); animation.reset(); };
  }, [animate, pulse]);

  return <View className={className} accessible accessibilityLabel={label}
    accessibilityRole="progressbar" accessibilityState={{ busy: true }}>
    <Animated.View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={animate ? { opacity: pulse.interpolate({ inputRange: [0, 0.5, 1], outputRange: [1, 0.55, 1] }) } : undefined}>
      {layouts[layout]}
    </Animated.View>
  </View>;
}
