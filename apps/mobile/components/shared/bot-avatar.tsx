import type { BotRecord } from "@ownbot/contracts";
import { StyleSheet, Text, View } from "react-native";
import { useTheme } from "../../lib/appearance/theme";

export function BotAvatar({ bot, size = 44 }: { bot: Pick<BotRecord, "name" | "avatar">; size?: number }) {
  const theme = useTheme();
  return (
    <View style={[styles.avatar, { width: size, height: size, borderRadius: size / 2, backgroundColor: theme.muted }]}>
      <Text style={{ color: theme.text, fontSize: size * 0.4 }}>{bot.name.slice(0, 1)}</Text>
    </View>
  );
}

const styles = StyleSheet.create({ avatar: { alignItems: "center", justifyContent: "center" } });
