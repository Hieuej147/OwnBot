import { useState, type ReactNode, type Ref } from "react";
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, Switch, View, type TextInputInstance, type TextInputProps } from "react-native";
import { Text, TextInput } from "./text";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Icon, type IconName } from "./icon";

const box = "min-h-12 rounded-xl border border-border bg-card px-4 py-2.5 text-base text-foreground";

/** A panel from the bottom of the screen. Back and a tap outside close it. */
export function Sheet({ title, open, onClose, onDismiss, children, reducedMotion }: {
  title: string; open: boolean; onClose: () => void; children: ReactNode; reducedMotion?: boolean;
  /** iOS only: runs once the sheet has closed, when another modal may open. */
  onDismiss?: () => void;
}) {
  const { bottom } = useSafeAreaInsets();
  return <Modal visible={open} transparent animationType={reducedMotion ? "none" : "fade"} statusBarTranslucent navigationBarTranslucent onRequestClose={onClose} onDismiss={onDismiss}>
    <KeyboardAvoidingView className="flex-1 justify-end bg-black/40" behavior="padding" keyboardVerticalOffset={-bottom}>
      <Pressable accessibilityRole="button" accessibilityLabel={`Close ${title}`} className="absolute inset-0" onPress={onClose} />
      <View accessibilityViewIsModal className="max-h-[80vh] shrink rounded-t-3xl bg-card pt-2.5" style={{ paddingBottom: bottom + 12 }}>
        <View className="mb-2 h-1 w-10 self-center rounded-full bg-border" />
        <Text accessibilityRole="header" numberOfLines={2} className="px-5 pb-2 text-lg font-semibold text-foreground">{title}</Text>
        <ScrollView keyboardShouldPersistTaps="handled" className="shrink grow-0" contentContainerClassName="px-2">{children}</ScrollView>
      </View>
    </KeyboardAvoidingView>
  </Modal>;
}

export function SheetItem({ label, detail, icon, selected, destructive, disabled, testID, onPress }: {
  label: string; detail?: string | undefined; icon?: IconName; selected?: boolean; destructive?: boolean; disabled?: boolean; testID?: string;
  onPress: () => void;
}) {
  const color = destructive ? "text-destructive" : "text-foreground";
  return <Pressable accessibilityRole="button" accessibilityState={{ selected, disabled }} testID={testID} disabled={disabled} onPress={onPress}
    className="min-h-13 flex-row items-center gap-3 rounded-xl px-3 py-2 active:bg-muted disabled:opacity-50">
    {icon && <Icon name={icon} className={color} />}
    <View className="flex-1">
      <Text className={`text-base ${color}`}>{label}</Text>
      {detail && <Text className="text-sm text-muted-foreground">{detail}</Text>}
    </View>
    {selected && <Icon name="check" className="text-foreground" />}
  </Pressable>;
}

export function Field({ label, note, error, children }: { label: string; note?: string | undefined; error?: string | undefined; children: ReactNode }) {
  return <View className="gap-1.5">
    <Text className="font-medium text-foreground">{label}</Text>
    {children}
    {error && <Text accessibilityRole="alert" className="text-destructive">{error}</Text>}
    {note && <Text className="text-sm text-muted-foreground">{note}</Text>}
  </View>;
}

export function TextField({ ref, label, note, error, lines, className, ...input }: Omit<TextInputProps, "multiline" | "numberOfLines"> & {
  ref?: Ref<TextInputInstance>; label: string; note?: string | undefined; error?: string | undefined; lines?: number;
}) {
  return <Field label={label} note={note} error={error}>
    <TextInput ref={ref} accessibilityLabel={label} placeholderTextColorClassName="accent-muted-foreground" {...input} multiline={!!lines}
      textAlignVertical={lines ? "top" : "center"} style={lines ? { minHeight: lines * 22 + 22 } : undefined} className={`${box} ${className ?? ""}`} />
  </Field>;
}

export type Option<Value extends string> = { value: Value; label: string; detail?: string | undefined };

export function SelectField<Value extends string>({ label, note, error, value, options, disabled, testID, onChange }: {
  label: string; note?: string | undefined; error?: string | undefined; value: Value; options: readonly Option<Value>[]; disabled?: boolean; testID?: string;
  onChange: (value: Value) => void;
}) {
  const [open, setOpen] = useState(false);
  const selected = options.find((option) => option.value === value)?.label ?? value;
  return <Field label={label} note={note} error={error}>
    <Pressable accessibilityRole="button" accessibilityLabel={`${label}: ${selected || "not set"}`} accessibilityState={{ disabled, expanded: open }}
      testID={testID} disabled={disabled} onPress={() => setOpen(true)}
      className="min-h-12 flex-row items-center gap-2 rounded-xl border border-border bg-card px-4 active:opacity-70 disabled:opacity-50">
      <Text numberOfLines={1} className="flex-1 text-base text-foreground">{selected || "Choose"}</Text>
      <Icon name="down" size={18} className="text-muted-foreground" />
    </Pressable>
    <Sheet title={label} open={open} onClose={() => setOpen(false)}>
      {options.map((option) => <SheetItem key={option.value} label={option.label} detail={option.detail} selected={option.value === value}
        testID={testID && `${testID}-${option.value || "default"}`} onPress={() => { setOpen(false); onChange(option.value); }} />)}
    </Sheet>
  </Field>;
}

export function ToggleField({ label, note, value, disabled, testID, onChange }: {
  label: string; note?: string | undefined; value: boolean; disabled?: boolean; testID?: string; onChange: (value: boolean) => void;
}) {
  return <View className="gap-1">
    <View className="min-h-12 flex-row items-center justify-between gap-3">
      <Text className="shrink text-base text-foreground">{label}</Text>
      <Switch accessibilityLabel={label} testID={testID} value={value} disabled={disabled} onValueChange={onChange} style={{ minWidth: 48, minHeight: 48 }} />
    </View>
    {note && <Text className="text-sm text-muted-foreground">{note}</Text>}
  </View>;
}

/** A titled block of rows on a settings screen. */
export function RowGroup({ title, children }: { title?: string; children: ReactNode }) {
  return <View className="gap-1">
    {title && <Text accessibilityRole="header" className="px-1 text-sm font-semibold text-muted-foreground">{title}</Text>}
    <View className="overflow-hidden rounded-2xl border border-border bg-card">{children}</View>
  </View>;
}

export function Row({ icon, label, detail, value, destructive, disabled, testID, onPress }: {
  icon?: IconName; label: string; detail?: string | undefined; value?: string | undefined; destructive?: boolean; disabled?: boolean; testID?: string;
  onPress: () => void;
}) {
  const color = destructive ? "text-destructive" : "text-foreground";
  return <Pressable accessibilityRole="button" accessibilityLabel={[label, value, detail].filter(Boolean).join(", ")} accessibilityState={{ disabled }}
    testID={testID} disabled={disabled} onPress={onPress}
    className="min-h-14 flex-row items-center gap-3 px-4 py-2.5 active:bg-muted disabled:opacity-50">
    {icon && <Icon name={icon} className={destructive ? color : "text-muted-foreground"} />}
    <View className="flex-1">
      <Text className={`text-base ${color}`}>{label}</Text>
      {detail && <Text numberOfLines={2} className="text-sm text-muted-foreground">{detail}</Text>}
    </View>
    {value && <Text numberOfLines={1} className="max-w-2/5 text-muted-foreground">{value}</Text>}
    {!destructive && <Icon name="right" size={18} className="text-muted-foreground" />}
  </Pressable>;
}
