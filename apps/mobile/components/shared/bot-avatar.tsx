import { DEFAULT_BOT_COLOR, resolveAvatar, type BotRecord } from "@ownbot/contracts";
import { memo, useEffect, useMemo, useState } from "react";
import { Animated, AppState, Easing, StyleSheet, View } from "react-native";
import Svg, { Ellipse, G, Path } from "react-native-svg";
import { useTheme } from "../../lib/appearance/theme";
import { ACCESSORIES, ACCESSORY_SINK, eyesFor } from "../../lib/avatar/faces";
import { blinking, breathing, glancing } from "../../lib/avatar/idle-motion";
import { avatarSpec } from "../../lib/avatar/parts";
import { bodyShape, UP } from "../../lib/avatar/shapes";
import { useReducedMotion } from "../../lib/avatar/use-reduced-motion";

type AvatarBot = Pick<BotRecord, "name" | "avatar"> & Partial<Pick<BotRecord, "color" | "id">>;
const viewBox = "-50 -56 100 100";
const radius = 30;

function colours(color: string | undefined) {
  const body = color && /^#[0-9a-f]{6}$/i.test(color) ? color : DEFAULT_BOT_COLOR;
  const rgb = [1, 3, 5].map((index) => Number.parseInt(body.slice(index, index + 2), 16));
  const brightness = rgb[0]! * 0.299 + rgb[1]! * 0.587 + rgb[2]! * 0.114;
  return {
    body, ink: brightness > 127.5 ? "#1b1b1b" : "#ffffff",
    accessory: `#${rgb.map((part) => Math.round(part * 0.66).toString(16).padStart(2, "0")).join("")}`,
  };
}

export const BotAvatar = memo(function BotAvatar({ bot, size = 44, animated = false }: {
  bot: AvatarBot; size?: number; animated?: boolean;
}) {
  const theme = useTheme();
  const reduced = useReducedMotion(animated);
  const [breath] = useState(() => new Animated.Value(0));
  const [blink] = useState(() => new Animated.Value(0));
  const [glance] = useState(() => new Animated.Value(0));
  const { shape, face, accessory } = useMemo(() => avatarSpec(resolveAvatar({
    id: bot.id ?? "000000", avatar: bot.avatar,
  })), [bot.id, bot.avatar]);
  const body = useMemo(() => bodyShape(shape), [shape]);
  const eyes = useMemo(() => eyesFor(shape, face), [shape, face]);
  const palette = colours(bot.color);

  useEffect(() => {
    if (!animated || reduced) return;
    let playing = false;
    const animations = ([[breath, breathing.duration], [blink, blinking.duration], [glance, glancing.duration]] as const)
      .map(([value, duration]) => Animated.loop(Animated.timing(value, {
        toValue: 1, duration, easing: Easing.linear, useNativeDriver: true, isInteraction: false,
      })));
    function update(active: boolean) {
      if (active === playing) return;
      playing = active;
      for (const animation of animations) {
        if (active) animation.start();
        else { animation.stop(); animation.reset(); }
      }
    }
    const app = AppState.addEventListener("change", (state) => update(state === "active"));
    update(AppState.currentState === "active");
    return () => { update(false); app.remove(); };
  }, [animated, blink, breath, glance, reduced]);

  const position = (coordinate: number) => (56 + coordinate * radius) * size / 100;
  const shadow = theme.secondary;
  return (
    <View accessible={false} importantForAccessibility="no-hide-descendants" style={{ width: size, height: size }}>
      <Svg width={size} height={size} viewBox={viewBox}>
        <Ellipse cy={radius * 1.12} rx={radius * 0.72} ry={radius * 0.11} fill={shadow} opacity={0.15} />
      </Svg>
      <Animated.View style={[StyleSheet.absoluteFill, animated && {
        transformOrigin: [size / 2, position(body.seat), 0],
        transform: [
          { scaleX: breath.interpolate({ inputRange: breathing.time, outputRange: breathing.width }) },
          { scaleY: breath.interpolate({ inputRange: breathing.time, outputRange: breathing.height }) },
        ],
      }]}>
        <Svg width={size} height={size} viewBox={viewBox}>
          <G scale={radius}>
            {ACCESSORIES[accessory].map((part) => {
              const reach = body.radius(part.at) - ACCESSORY_SINK;
              const angle = (part.at - UP) * 180 / Math.PI;
              return <Path key={`${part.at}:${part.d}`} d={part.d}
                transform={`translate(${Math.cos(part.at) * reach} ${Math.sin(part.at) * reach}) rotate(${angle})`}
                fill={part.mode === "fill" ? palette.accessory : "none"}
                stroke={part.mode === "stroke" ? palette.accessory : undefined} strokeWidth={part.width} strokeLinecap="round" />;
            })}
            <Path d={body.path} fill={palette.body} />
            <Ellipse cx={-0.4} cy={-0.52} rx={0.3} ry={0.15} fill="#ffffff" opacity={0.24} transform="rotate(-28 -0.4 -0.52)" />
          </G>
        </Svg>
        <Animated.View style={[StyleSheet.absoluteFill, animated && {
          transformOrigin: [size / 2, position(eyes.y), 0],
          transform: [
            { translateX: glance.interpolate({ inputRange: glancing.time, outputRange: glancing.shift.map((shift) => shift * radius * size / 100) }) },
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
