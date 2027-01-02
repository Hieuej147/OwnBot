import { Pressable, View } from "react-native";
import { Text } from "../shared/text";
import { Icon } from "../shared/icon";

export function Checkable({ label, description, role = "checkbox", checked, disabled, onPress }: {
  label: string; description?: string | undefined; role?: "checkbox" | "radio"; checked: boolean; disabled: boolean; onPress: () => void;
}) {
  return <Pressable accessibilityRole={role} accessibilityState={{ checked, disabled }} disabled={disabled} onPress={onPress}
    className={`min-h-12 flex-row items-center gap-2 rounded-lg border p-2 ${checked ? "border-primary bg-muted" : "border-border bg-card"}`}>
    <View className={`size-5.5 items-center justify-center border border-muted-foreground ${role === "radio" ? "rounded-full" : "rounded-sm"}`}>
      {checked && <Icon name="check" className="text-foreground" size={16} />}
    </View>
    <View className="shrink">
      <Text className="text-foreground">{label}</Text>
      {description && <Text className="text-muted-foreground">{description}</Text>}
    </View>
  </Pressable>;
}
