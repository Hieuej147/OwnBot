import * as Clipboard from "expo-clipboard";
import { RichUiLinkUrlSchema } from "@ownbot/contracts";
import { useState, type ReactNode } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useTheme } from "../../lib/appearance/theme";
import { Icon } from "../shared/icon";

export function copyText(text: string) {
  void Clipboard.setStringAsync(text).catch(() => undefined);
}

export function openHttp(url: string) {
  if (RichUiLinkUrlSchema.safeParse(url).success) void Linking.openURL(url).catch(() => undefined);
}

export function WebLink({ label, url }: { label: string; url: string }) {
  const theme = useTheme();
  return <Pressable accessibilityRole="link" onPress={() => openHttp(url)} style={styles.action}>
    <Icon name="link" size={18} color={theme.secondary} />
    <Text style={{ color: theme.text, textDecorationLine: "underline", flexShrink: 1 }}>{label}</Text>
  </Pressable>;
}

export function Disclosure({ label, children, initiallyOpen = false, testID }: {
  label: string; children: ReactNode; initiallyOpen?: boolean; testID?: string | undefined;
}) {
  const [open, setOpen] = useState<boolean>();
  const expanded = open ?? initiallyOpen;
  const theme = useTheme();
  return <View>
    <Pressable testID={testID} accessibilityRole="button" accessibilityState={{ expanded }}
      onPress={() => setOpen(!expanded)} style={styles.action}>
      <Icon name={expanded ? "down" : "right"} size={16} color={theme.secondary} />
      <Text style={[styles.disclosure, { color: theme.secondary }]}>{label}</Text>
    </Pressable>
    {expanded && children}
  </View>;
}

export function CodeBlock({ code, language, complete = true }: { code: string; language?: string | undefined; complete?: boolean }) {
  const theme = useTheme();
  return <View style={[styles.code, { backgroundColor: theme.muted, borderColor: theme.border }]}>
    <View style={styles.codeHeader}>
      <Text style={{ color: theme.secondary, flex: 1 }}>{language || "Code"}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Copy code" accessibilityState={{ disabled: !complete }}
        disabled={!complete} onPress={() => copyText(code)} style={styles.copy}>
        <Icon name="copy" color={complete ? theme.text : theme.secondary} size={19} />
      </Pressable>
    </View>
    <ScrollView horizontal keyboardShouldPersistTaps="handled" nestedScrollEnabled>
      <Text selectable style={[styles.codeText, { color: theme.text }]}>{code}</Text>
    </ScrollView>
  </View>;
}

const styles = StyleSheet.create({
  action: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8 },
  disclosure: { flexShrink: 1, fontWeight: "500" },
  code: { borderWidth: 1, borderRadius: 8, overflow: "hidden" },
  codeHeader: { alignItems: "center", flexDirection: "row", paddingLeft: 12 },
  copy: { minHeight: 48, minWidth: 48, alignItems: "center", justifyContent: "center" },
  codeText: { fontFamily: "monospace", paddingHorizontal: 12, paddingBottom: 12, fontSize: 14 },
});
