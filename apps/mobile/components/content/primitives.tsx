import * as Clipboard from "expo-clipboard";
import { RichUiLinkUrlSchema } from "@ownbot/contracts";
import { useState, type ReactNode } from "react";
import { Linking, Pressable, ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import { Icon } from "../shared/icon";

export function copyText(text: string) {
  void Clipboard.setStringAsync(text).catch(() => undefined);
}

export function openHttp(url: string) {
  if (RichUiLinkUrlSchema.safeParse(url).success) void Linking.openURL(url).catch(() => undefined);
}

export function WebLink({ label, url, color }: { label: string; url: string; color?: string | undefined }) {
  return <Pressable accessibilityRole="link" onPress={() => openHttp(url)} className="min-h-12 flex-row items-center gap-2 active:opacity-70">
    <Icon name="link" size={18} className="text-muted-foreground" />
    <Text className="shrink text-foreground underline" style={{ color }}>{label}</Text>
  </Pressable>;
}

export function Disclosure({ label, children, initiallyOpen = false, testID, leading }: {
  label: string; children: ReactNode; leading?: ReactNode; initiallyOpen?: boolean; testID?: string | undefined;
}) {
  const [open, setOpen] = useState<boolean>();
  const expanded = open ?? initiallyOpen;
  return <View>
    <Pressable testID={testID} accessibilityRole="button" accessibilityState={{ expanded }}
      onPress={() => setOpen(!expanded)} className="min-h-12 flex-row items-center gap-2 active:opacity-70">
      <Icon name={expanded ? "down" : "right"} size={16} className="text-muted-foreground" />
      {leading}
      <Text className="shrink font-medium text-muted-foreground">{label}</Text>
    </Pressable>
    {expanded && children}
  </View>;
}

/** `wrap` shows long lines in full. Use it where a person decides from the text, so that nothing is hidden past the edge. */
export function CodeBlock({ code, language, complete = true, wrap = false }: {
  code: string; language?: string | undefined; complete?: boolean; wrap?: boolean;
}) {
  const text = <Text selectable className="px-3 pb-3 font-mono text-sm text-foreground">{code}</Text>;
  return <View className={`overflow-hidden rounded-lg bg-muted ${wrap ? "" : "border border-border"}`}>
    <View className="flex-row items-center pl-3">
      <Text className="flex-1 text-muted-foreground">{language || "Code"}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Copy code" accessibilityState={{ disabled: !complete }}
        disabled={!complete} onPress={() => copyText(code)} className="min-h-12 min-w-12 items-center justify-center active:opacity-70">
        <Icon name="copy" className={complete ? "text-foreground" : "text-muted-foreground"} size={19} />
      </Pressable>
    </View>
    {wrap ? text : <ScrollView horizontal keyboardShouldPersistTaps="handled" nestedScrollEnabled>{text}</ScrollView>}
  </View>;
}
