import { resolveAvatar, type BotRecord } from "@ownbot/contracts";
import { memo, useLayoutEffect, useMemo, useState } from "react";
import { Animated, Easing, StyleSheet, View } from "react-native";
import Svg, { Ellipse, G, Path } from "react-native-svg";
import { useTheme } from "../../lib/appearance/theme";
import { eyesFor } from "../../lib/avatar/faces";
import { avatarAccessories, avatarHighlight, avatarPalette, avatarRadius as radius, avatarShadow, avatarViewBox as viewBox } from "../../lib/avatar/frame";
import { blinking, breathing, glancing } from "../../lib/avatar/idle-motion";
import { loadingMotions, type LoadingMotion } from "../../lib/avatar/loading-motion";
import { avatarSpec } from "../../lib/avatar/parts";
import { bodyShape } from "../../lib/avatar/shapes";

type AvatarBot = Pick<BotRecord, "name" | "avatar"> & Partial<Pick<BotRecord, "color" | "id">>;

function timing(value: Animated.Value, duration: number) {
  return Animated.timing(value, { toValue: 1, duration, easing: Easing.linear, useNativeDriver: true, isInteraction: false });
}

export const BotAvatar = memo(function BotAvatar({ bot, size = 44, motion, duration }: {
  bot: AvatarBot; size?: number; motion?: LoadingMotion | undefined; duration?: number | undefined;
}) {
  const theme = useTheme();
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
  const idle = motion === "idle" || (motion === "hatch" && hatched);
  const pose = motion && !idle ? loadingMotions[motion] : undefined;

  useLayoutEffect(() => {
    if (idle) {
      const animations = ([[breath, breathing.duration], [blink, blinking.duration], [glance, glancing.duration]] as const)
        .map(([value, duration]) => Animated.loop(timing(value, duration)));
      animations.forEach((animation) => animation.start());
      return () => animations.forEach((animation) => { animation.stop(); animation.reset(); });
    }
    if (!pose) return;
    const move = timing(progress, duration ?? pose.duration);
    const animation = pose.loop ? Animated.loop(move) : move;
    animation.start(({ finished }) => { if (finished && motion === "hatch") setHatched(true); });
    return () => { animation.stop(); animation.reset(); };
  }, [blink, breath, duration, glance, idle, motion, pose, progress]);

  const position = (coordinate: number) => (56 + coordinate * radius) * size / 100;
  const length = (amount: number) => amount * radius * size / 100;
  const transform = pose ? [
    { translateY: progress.interpolate({ inputRange: pose.time, outputRange: pose.lift.map(length) }) },
    { rotate: progress.interpolate({ inputRange: pose.time, outputRange: pose.rotation }) },
    { scaleX: progress.interpolate({ inputRange: pose.time, outputRange: pose.width }) },
    { scaleY: progress.interpolate({ inputRange: pose.time, outputRange: pose.height }) },
  ] : idle ? [
    { scaleX: breath.interpolate({ inputRange: breathing.time, outputRange: breathing.width }) },
    { scaleY: breath.interpolate({ inputRange: breathing.time, outputRange: breathing.height }) },
  ] : undefined;
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size }}>
      <Svg width={size} height={size} viewBox={viewBox}>
        <Ellipse {...avatarShadow} fill={theme.secondary} />
      </Svg>
      <Animated.View style={[StyleSheet.absoluteFill, transform && {
        transformOrigin: [size / 2, position(body.seat), 0], transform,
      }]}>
        <Svg width={size} height={size} viewBox={viewBox}>
          <G scale={radius}>
            {parts.map((part) => <Path key={`${part.at}:${part.d}`} d={part.d} transform={part.transform}
                fill={part.mode === "fill" ? palette.accessory : "none"}
                stroke={part.mode === "stroke" ? palette.accessory : undefined} strokeWidth={part.width} strokeLinecap="round" />)}
            <Path d={body.path} fill={palette.body} />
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
            <G scale={radius} fill={palette.ink}><Path d={eyes.left} /><Path d={eyes.right} /></G>
          </Svg>
        </Animated.View>
      </Animated.View>
    </View>
  );
});
