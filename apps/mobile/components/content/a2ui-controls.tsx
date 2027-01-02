import { ratingMarks } from "@ownbot/client-core";
import { a2uiMediaSource, type A2uiRenderComponent } from "@ownbot/contracts";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { Text, TextInput } from "../shared/text";
import { useTheme } from "../../lib/appearance/theme";
import { Icon } from "../shared/icon";
import { ArtifactImage } from "./a2ui-blocks";
import { useField } from "./a2ui-form";
import { useVisualMedia, useVisualScope } from "./visual-scope";

type Component<Name extends A2uiRenderComponent["component"]> = Extract<A2uiRenderComponent, { component: Name }>;
type ControlProps<Name extends A2uiRenderComponent["component"]> = { component: Component<Name>; path: string | undefined };

export function CatalogIcon({ name, color, size = 17 }: Pick<Component<"Icon">, "name" | "color"> & { size?: number }) {
  const icon = name === "warning" ? "alert" : name === "error" ? "close" : name;
  return <Icon name={icon} color={color} className="text-muted-foreground" size={size} />;
}

export function ToggleControl({ component, path }: ControlProps<"Toggle">) {
  const field = useField(path, component.value);
  const { primary } = useVisualScope();
  const theme = useTheme();
  const { label, variant, size } = component;
  const accent = component.color ?? primary ?? theme.primary;
  const mark = field.value ? component.onIcon : component.offIcon;
  const button = variant === "button";
  const checkbox = variant === "checkbox";
  const height = { sm: 18, md: 23, lg: 28 }[size];
  if (variant === "pill") return <Pressable accessibilityRole="switch" accessibilityLabel={label ?? "Toggle"}
    accessibilityState={{ checked: field.value, disabled: field.disabled }} disabled={field.disabled} onPress={() => field.update(!field.value)}
    className="min-h-12 flex-row items-center gap-2 self-start rounded-full border border-border px-3 disabled:opacity-50"
    style={field.value ? { borderColor: accent, backgroundColor: theme.muted } : undefined}>
    {mark && <CatalogIcon name={mark} color={field.value ? accent : undefined} />}
    <Text className="font-medium text-foreground" style={{ color: field.value ? accent : undefined, fontSize: height * 0.7 }}>{label ?? "Toggle"}</Text>
    <Text className="text-xs text-muted-foreground">{field.value ? "On" : "Off"}</Text>
  </Pressable>;
  return <Pressable accessibilityRole={button ? "togglebutton" : checkbox ? "checkbox" : "switch"}
    accessibilityLabel={label ?? "Toggle"} accessibilityState={{ checked: field.value, disabled: field.disabled }}
    disabled={field.disabled} onPress={() => field.update(!field.value)}
    className={`min-h-12 self-start flex-row items-center gap-2 disabled:opacity-50 ${button ? "rounded-lg border border-border px-3" : ""}`}
    style={button && field.value ? { borderColor: accent } : undefined}>
    {!button && <View className={`justify-center p-0.5 ${field.value ? "items-end" : "items-start"}`} style={{
      width: checkbox ? height : height * 1.8, height, backgroundColor: field.value ? accent : theme.muted,
      borderRadius: variant === "square" || checkbox ? 3 : height / 2,
    }}>
      {checkbox ? field.value && <CatalogIcon name={mark ?? "check"} color={theme.background} size={height - 4} />
        : <View className="items-center justify-center bg-background" style={{
          width: height - 4, height: height - 4, borderRadius: variant === "square" ? 2 : height / 2,
        }}>{mark && <CatalogIcon name={mark} size={height - 7} />}</View>}
    </View>}
    {button && mark && <CatalogIcon name={mark} color={field.value ? accent : undefined} />}
    <Text className="shrink font-medium text-foreground" style={{ fontSize: height > 23 ? 17 : height < 23 ? 13 : 15,
      color: button && field.value ? accent : undefined }}>
      {label ?? (button ? "Toggle" : "")}
    </Text>
  </Pressable>;
}

export function SegmentedControl({ component, path }: ControlProps<"SegmentedControl">) {
  const field = useField(path, component.value);
  const { primary } = useVisualScope();
  const theme = useTheme();
  const accent = component.color ?? primary ?? theme.primary;
  const { variant } = component;
  return <View accessibilityRole="radiogroup" className={`flex-row flex-wrap gap-1 ${variant === "boxed" ? "rounded-lg border border-border p-1" : ""}`}>
    {component.options.map(({ value, label, icon }) => {
      const checked = field.value === value;
      return <Pressable key={value} accessibilityRole="radio" accessibilityState={{ checked, disabled: field.disabled }}
        disabled={field.disabled} onPress={() => field.update(value)}
        className={`min-h-12 flex-row items-center gap-1.5 px-2.5 disabled:opacity-50 ${variant === "pill" ? "rounded-full" : variant === "boxed" ? "rounded" : "border-b-2"}`}
        style={variant === "underline" ? { borderColor: checked ? accent : "transparent" }
          : { backgroundColor: checked ? theme.muted : undefined }}>
        {icon && <CatalogIcon name={icon} color={checked ? accent : undefined} />}
        <Text className="text-foreground" style={{ color: checked ? accent : undefined }}>{label}</Text>
      </Pressable>;
    })}
  </View>;
}

export function RatingControl({ component, path }: ControlProps<"Rating">) {
  const field = useField(path, component.value);
  const { primary } = useVisualScope();
  const theme = useTheme();
  const accent = component.color ?? primary ?? theme.primary;
  const max = component.max ?? 5;
  // Each mark holds one target, or two halves with allowHalf; picking the current value clears it.
  const parts = component.allowHalf ? 2 : 1;
  return <View className="gap-1">
    <View accessibilityRole={component.readOnly ? undefined : "radiogroup"} accessibilityLabel="Rating" className="flex-row flex-wrap gap-1">
      {Array.from({ length: max }, (_, index) => <View key={index} style={{ width: 27 }}>
        <Text accessibilityElementsHidden importantForAccessibility="no" className="text-xl text-muted-foreground opacity-50">{ratingMarks[component.shape]}</Text>
        <View pointerEvents="none" className="absolute left-0 overflow-hidden" style={{ width: `${Math.min(1, Math.max(0, field.value - index)) * 100}%` }}>
          <Text accessibilityElementsHidden importantForAccessibility="no" className="text-xl" style={{ color: accent, width: 27 }} numberOfLines={1}>{ratingMarks[component.shape]}</Text>
        </View>
        {!component.readOnly && Array.from({ length: parts }, (_, part) => {
          const value = index + (part + 1) / parts;
          return <Pressable key={part} accessibilityRole="radio" accessibilityLabel={`${value} / ${max}`}
            accessibilityState={{ checked: field.value === value, disabled: field.disabled }} disabled={field.disabled}
            onPress={() => field.update(field.value === value ? 0 : value)}
            className="absolute inset-y-0" style={{ left: `${(part * 100) / parts}%`, width: `${100 / parts}%` }} />;
        })}
      </View>)}
    </View>
    <Text className="text-foreground">{field.value} / {max}</Text>
  </View>;
}

export function RadioCardsControl({ component, path }: ControlProps<"RadioCards">) {
  const field = useField(path, component.value);
  const { primary } = useVisualScope();
  const theme = useTheme();
  const { resolutions } = useVisualMedia();
  const values = Array.isArray(field.value) ? field.value : [field.value];
  const accent = component.color ?? primary ?? theme.primary;
  return <View accessibilityRole={component.multiSelect ? undefined : "radiogroup"} className="flex-row flex-wrap">
    {component.options.map(({ value, label, description, icon, imageUrl, artifactId }) => {
      const checked = values.includes(value);
      const image = a2uiMediaSource(resolutions, "image", { url: imageUrl, artifactId }).artifactId;
      return <View key={value} className="p-1" style={{ width: `${100 / component.columns}%` }}>
        <Pressable accessibilityRole={component.multiSelect ? "checkbox" : "radio"} accessibilityState={{ checked, disabled: field.disabled }}
          disabled={field.disabled} onPress={() => field.update(component.multiSelect
            ? checked ? values.filter((item) => item !== value) : [...values, value] : value)}
          className="min-h-12 gap-1 rounded-lg border border-border bg-card p-2 disabled:opacity-50" style={{ borderColor: checked ? accent : undefined }}>
          {image && <ArtifactImage id={image} alt="" style={{ height: 64, width: "100%", borderRadius: 4 }} fallback={null} />}
          {icon && <CatalogIcon name={icon} color={checked ? accent : undefined} />}
          <Text className="font-semibold text-foreground" style={{ color: checked ? accent : undefined }}>{label}</Text>
          {description && <Text className="text-sm text-muted-foreground">{description}</Text>}
        </Pressable>
      </View>;
    })}
  </View>;
}

export function ColorPickerControl({ component, path }: ControlProps<"ColorPicker">) {
  const field = useField(path, component.value);
  const [draft, setDraft] = useState<string>();
  return <View className="gap-2">
    <View className="flex-row flex-wrap items-center gap-2">
      {component.swatches?.map((color, index) => {
        const selected = field.value.toLowerCase() === color.toLowerCase();
        return <Pressable key={index} accessibilityRole="button" accessibilityLabel={color} accessibilityState={{ selected, disabled: field.disabled }}
          className={`size-11 rounded-lg border border-border ${selected ? "border-4" : ""}`}
          style={{ backgroundColor: color }} disabled={field.disabled} onPress={() => { setDraft(undefined); field.update(color); }} />;
      })}
    </View>
    {component.allowCustom ? <TextInput accessibilityLabel="Custom color" className="min-h-12 rounded-lg border border-border px-2 text-foreground"
      value={draft ?? field.value} autoCapitalize="none" autoCorrect={false} maxLength={7} editable={!field.disabled}
      onBlur={() => setDraft(undefined)} onChangeText={(text) => {
        setDraft(text);
        if (/^#[0-9a-fA-F]{6}$/.test(text)) field.update(text);
      }} /> : <Text className="text-foreground">{field.value}</Text>}
  </View>;
}
