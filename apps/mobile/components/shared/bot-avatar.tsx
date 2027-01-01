import { resolveAvatar, type BotRecord } from "@ownbot/contracts";
import { memo, useLayoutEffect, useMemo, useState } from "react";
import { Animated, Easing, StyleSheet, View, type ViewStyle } from "react-native";
import { Text } from "./text";
import Svg, { Circle, Ellipse, G, Path } from "react-native-svg";
import { useTheme } from "../../lib/appearance/theme";
import { eyesFor } from "../../lib/avatar/faces";
import { avatarAccessories, avatarHighlight, avatarPalette, avatarRadius as radius, avatarShadow, avatarViewBox as viewBox } from "../../lib/avatar/frame";
import { blinking, breathing, glancing } from "../../lib/avatar/idle-motion";
import { loadingMotions, type LoadingMotion } from "../../lib/avatar/loading-motion";
import { avatarSpec } from "../../lib/avatar/parts";
import { bodyShape } from "../../lib/avatar/shapes";
import { useReducedMotion } from "../../lib/avatar/use-reduced-motion";

type AvatarBot = Pick<BotRecord, "name" | "avatar"> & Partial<Pick<BotRecord, "color" | "id">>;

/** How far a failed or rate-limited body moves towards its own grey, as on the web. */
const GREY: Partial<Record<LoadingMotion, number>> = { failed: 0.55, "rate-limited": 0.35 };
/** The three thought dots of Thinking, in body units: x, y, radius. */
const THOUGHT_DOTS = [[0.62, -1.06, 0.06], [0.86, -1.3, 0.08], [1.14, -1.52, 0.105]] as const;
const RING = 1.32;

function timing(value: Animated.Value, duration: number) {
  return Animated.timing(value, { toValue: 1, duration, easing: Easing.linear, useNativeDriver: true, isInteraction: false });
}

function greyed(color: string, amount: number) {
  const rgb = [1, 3, 5].map((index) => Number.parseInt(color.slice(index, index + 2), 16));
  const grey = rgb[0]! * 0.299 + rgb[1]! * 0.587 + rgb[2]! * 0.114;
  return `#${rgb.map((part) => Math.round(part + (grey - part) * amount).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * A bot avatar. `motion` comes from client-core avatarMotion; without one the avatar is drawn still.
 * Each motion poses the body and draws the same signs as the web: thought dots, a working ring, a ?
 * badge, a !, grey and pause eyes, closed eyes, a play sign, and a passed dot. Reduced motion keeps
 * the signs and drops the movement.
 */
export const BotAvatar = memo(function BotAvatar({ bot, size = 44, motion }: {
  bot: AvatarBot; size?: number; motion?: LoadingMotion | undefined;
}) {
  const theme = useTheme();
  const reduced = useReducedMotion(motion !== undefined);
  const [breath] = useState(() => new Animated.Value(0));
  const [blink] = useState(() => new Animated.Value(0));
  const [glance] = useState(() => new Animated.Value(0));
  const [progress] = useState(() => new Animated.Value(0));
  const [hatched, setHatched] = useState(false);
  const { shape, face, accessory } = useMemo(() => avatarSpec(resolveAvatar({
    id: bot.id ?? "000000", avatar: bot.avatar,
  })), [bot.id, bot.avatar]);
  const body = useMemo(() => bodyShape(shape), [shape]);
  const eyes = useMemo(() => eyesFor(shape, face), [shape, face]);
  const parts = useMemo(() => avatarAccessories(body, accessory), [body, accessory]);
  const palette = useMemo(() => avatarPalette(bot.color), [bot.color]);
  const idle = !reduced && (motion === "idle" || (motion === "hatch" && hatched));
  const pose = !reduced && motion && motion !== "idle" && !idle ? loadingMotions[motion] : undefined;

  useLayoutEffect(() => {
    if (idle) {
      const animations = ([[breath, breathing.duration], [blink, blinking.duration], [glance, glancing.duration]] as const)
        .map(([value, duration]) => Animated.loop(timing(value, duration)));
      animations.forEach((animation) => animation.start());
      return () => animations.forEach((animation) => { animation.stop(); animation.reset(); });
    }
    if (!pose) return;
    const move = timing(progress, pose.duration);
    const animation = pose.loop ? Animated.loop(move) : move;
    animation.start(({ finished }) => { if (finished && motion === "hatch") setHatched(true); });
    return () => { animation.stop(); animation.reset(); };
  }, [blink, breath, glance, idle, motion, pose, progress]);

  const position = (coordinate: number) => (56 + coordinate * radius) * size / 100;
  const length = (amount: number) => amount * radius * size / 100;
  /** A square of half-width `r` around a point in body units. */
  const around = (x: number, y: number, r: number): ViewStyle => ({
    position: "absolute", left: size / 2 + length(x - r), top: position(y) - length(r), width: length(2 * r), height: length(2 * r),
  });
  const along = (input: number[], output: number[]) => pose ? progress.interpolate({ inputRange: input, outputRange: output }) : output[0]!;
  const transform = pose ? [
    { translateY: progress.interpolate({ inputRange: pose.time, outputRange: pose.lift.map(length) }) },
    { rotate: progress.interpolate({ inputRange: pose.time, outputRange: pose.rotation }) },
    { scaleX: progress.interpolate({ inputRange: pose.time, outputRange: pose.width }) },
    { scaleY: progress.interpolate({ inputRange: pose.time, outputRange: pose.height }) },
  ] : idle ? [
    { scaleX: breath.interpolate({ inputRange: breathing.time, outputRange: breathing.width }) },
    { scaleY: breath.interpolate({ inputRange: breathing.time, outputRange: breathing.height }) },
  ] : undefined;
  const grey = motion ? GREY[motion] : undefined;
  const fill = grey ? greyed(palette.body, grey) : palette.body;
  const bar = (x: number) => `M${x} ${eyes.y - 0.15}h0.1v0.3h-0.1z`;
  const glyph = (text: string, x: number, y: number, scale: number) => (
    <View style={[around(x, y, scale), styles.center]}>
      <Text style={{ color: theme.text, fontSize: length(scale * 1.7), fontWeight: "700", lineHeight: length(scale * 2) }}>{text}</Text>
    </View>
  );
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size }}>
      <Svg width={size} height={size} viewBox={viewBox}>
        <Ellipse {...avatarShadow} fill={theme.secondary} />
      </Svg>
      {motion === "working" && (
        <Animated.View style={[around(0, 0, RING + 0.05), {
          transform: [{ rotate: pose ? progress.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) : "0deg" }],
        }]}>
          <Svg width="100%" height="100%" viewBox="-1.37 -1.37 2.74 2.74">
            <Circle r={RING} fill="none" stroke={palette.accessory} strokeOpacity={0.16} strokeWidth={0.07} />
            <Circle r={RING} fill="none" stroke={palette.accessory} strokeWidth={0.07} strokeLinecap="round"
              strokeDasharray={[RING * Math.PI * 0.52, RING * Math.PI * 1.48]} />
          </Svg>
        </Animated.View>
      )}
      <Animated.View style={[StyleSheet.absoluteFill, transform && {
        transformOrigin: [size / 2, position(body.seat), 0], transform,
      }]}>
        <Svg width={size} height={size} viewBox={viewBox}>
          <G scale={radius}>
            {parts.map((part) => <Path key={`${part.at}:${part.d}`} d={part.d} transform={part.transform}
                fill={part.mode === "fill" ? palette.accessory : "none"}
                stroke={part.mode === "stroke" ? palette.accessory : undefined} strokeWidth={part.width} strokeLinecap="round" />)}
            <Path d={body.path} fill={fill} />
            <Ellipse {...avatarHighlight} />
          </G>
        </Svg>
        <Animated.View style={[StyleSheet.absoluteFill, idle && {
          transformOrigin: [size / 2, position(eyes.y), 0],
          transform: [
            { translateX: glance.interpolate({ inputRange: glancing.time, outputRange: glancing.shift.map(length) }) },
            { scaleY: blink.interpolate({ inputRange: blinking.time, outputRange: blinking.scale }) },
          ],
        }]}>
          <Svg width={size} height={size} viewBox={viewBox}>
            <G scale={radius} fill={palette.ink} stroke={palette.ink}>
              {motion === "asleep" ? <>
                <Path d={`M-0.42 ${eyes.y}H-0.16`} strokeWidth={0.07} strokeLinecap="round" />
                <Path d={`M0.16 ${eyes.y}H0.42`} strokeWidth={0.07} strokeLinecap="round" />
              </> : motion === "rate-limited" ? <>
                <Path d={bar(-0.26)} strokeWidth={0} />
                <Path d={bar(0.16)} strokeWidth={0} />
              </> : <>
                <Path d={eyes.left} strokeWidth={0} />
                <Path d={eyes.right} strokeWidth={0} />
              </>}
            </G>
          </Svg>
        </Animated.View>
      </Animated.View>
      {motion === "thinking" && THOUGHT_DOTS.map(([x, y, r], index) => (
        <Animated.View key={index} style={[around(x, y, r), {
          borderRadius: length(r), backgroundColor: palette.accessory,
          opacity: pose ? along([0, 0.15 + 0.2 * index, 0.35 + 0.2 * index, 0.55 + 0.2 * index, 1], [0.25, 0.25, 1, 0.25, 0.25]) : 1,
        }]} />
      ))}
      {motion === "waiting" && (
        <Animated.View style={[around(0.77, -0.72, 0.3), styles.center, {
          borderRadius: length(0.3), backgroundColor: theme.primary,
          transform: [{ scale: along([0, 0.5, 1], [1, 1.08, 1]) }],
        }]}>
          <Text style={{ color: theme.onPrimary, fontSize: length(0.4), fontWeight: "700", lineHeight: length(0.5) }}>?</Text>
        </Animated.View>
      )}
      {motion === "failed" && glyph("!", 0.05, -1.45, 0.22)}
      {motion === "routine" && glyph("▶", 0, -1.5, 0.2)}
      {motion === "handoff" && (
        <Animated.View style={[around(0.85, -0.2, 0.2), {
          borderRadius: length(0.2), backgroundColor: palette.body,
          opacity: along([0, 0.2, 0.6, 0.75, 1], [1, 1, 1, 0, 0]),
          transform: [{ translateX: along([0, 0.2, 0.75, 1], [0, 0, length(1.1), length(1.1)]) }],
        }]} />
      )}
    </View>
  );
});

const styles = StyleSheet.create({ center: { alignItems: "center", justifyContent: "center" } });
