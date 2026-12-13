import { Pressable, Text, View } from "react-native";
import type { ReactNode } from "react";
import { Icon, type IconName } from "../shared/icon";

export function IconButton({ icon, label, onPress, testID, primary }: {
  icon: IconName; label: string; onPress: () => void; testID?: string; primary?: boolean;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} testID={testID}
      className={`min-h-12 min-w-12 items-center justify-center rounded-full ${primary ? "bg-primary active:opacity-80" : "active:bg-muted"}`}>
      <Icon name={icon} className={primary ? "text-primary-foreground" : "text-foreground"} />
    </Pressable>
  );
}

export function ScreenHeader({ title, back, children }: { title: string; back?: () => void; children?: ReactNode }) {
  return (
    <View className="flex-row items-center gap-1.5 px-3 py-2">
      {back && <IconButton icon="back" label="Back" onPress={back} testID="screen-back" />}
      <Text accessibilityRole="header" numberOfLines={1} className="mx-1.5 flex-1 text-2xl font-bold text-foreground">{title}</Text>
      {children}
    </View>
  );
}
