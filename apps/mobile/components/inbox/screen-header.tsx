import { Pressable, View } from "react-native";
import { Text } from "../shared/text";
import type { ReactNode } from "react";
import { Icon, type IconName } from "../shared/icon";

export function IconButton({ icon, label, onPress, testID, primary }: {
  icon: IconName; label: string; onPress: () => void; testID?: string; primary?: boolean;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} testID={testID}
      className={`size-12 items-center justify-center rounded-full ${primary ? "bg-primary active:opacity-80" : "border border-border bg-card active:bg-muted"}`}>
      <Icon name={icon} className={primary ? "text-primary-foreground" : "text-foreground"} />
    </Pressable>
  );
}

export function ScreenHeader({ title, subtitle, back, children }: { title: string; subtitle?: ReactNode; back?: () => void; children?: ReactNode }) {
  return (
    <View className="flex-row items-center gap-2 px-4 py-2.5">
      {back && <IconButton icon="back" label="Back" onPress={back} testID="screen-back" />}
      <View className="mx-1 min-w-0 flex-1">
        <Text accessibilityRole="header" numberOfLines={1} className={subtitle ? "text-lg font-semibold text-foreground" : "text-[26px] font-semibold tracking-tight text-foreground"}>{title}</Text>
        {subtitle}
      </View>
      {children}
    </View>
  );
}
