import DateTimePicker from "@react-native-community/datetimepicker";
import Slider from "@react-native-community/slider";
import { a2uiDateInputType, type A2uiActionRequest, type A2uiActionValue, type A2uiComposition, type A2uiRenderNode } from "@ownbot/contracts";
import { uuid } from "expo";
import { createContext, useContext, useLayoutEffect, useMemo, useReducer, useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useTheme } from "../../lib/appearance/theme";
import type { SurfaceForm } from "../../lib/content/form-state";
import { Button } from "../shared/button";
import { Checkable } from "./checkable";

const FormContext = createContext({
  values: new Map<string, A2uiActionValue>(), editable: false, canSubmit: false,
  update: (_path: string, _value: A2uiActionValue) => {},
  submit: (_componentId: string, _actionId: string) => {},
});

export function SurfaceComposition({ input, root, revision, preview, form, editable, submit, children }: {
  input: A2uiComposition; root: A2uiRenderNode; revision: number; preview: boolean; editable: boolean;
  form: SurfaceForm; submit: ((request: A2uiActionRequest) => Promise<void>) | undefined; children: ReactNode;
}) {
  const theme = useTheme();
  const version = useMemo(() => ({ root, revision, preview }), [preview, revision, root]);
  const [values, setValues] = useState(() => new Map<string, A2uiActionValue>());
  const [error, setError] = useState<string>();
  const [, updatePending] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => {
    setValues(form.reconcile(version));
  }, [form, version]);
  useLayoutEffect(() => setError(undefined), [revision]);
  const pending = form.isPending();
  const enabled = editable && !pending;

  return <FormContext.Provider value={{
    values, editable: enabled, canSubmit: enabled && !!submit,
    update: (path, value) => { if (!form.isPending()) setValues(form.edit(path, value)); },
    submit: (id, action) => {
      if (!enabled || !submit) return;
      setError(undefined);
      void form.submit(input, version, id, action, uuid.v4, submit, updatePending).catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Could not send the action. Try again.");
      });
    },
  }}>
    {children}
    {pending && <Text accessibilityLiveRegion="polite" style={{ color: theme.secondary }}>Sending to the bot…</Text>}
    {error && <Text accessibilityRole="alert" style={{ color: theme.error }}>{error}</Text>}
  </FormContext.Provider>;
}

function useField<T extends A2uiActionValue>(path: string | undefined, fallback: T) {
  const form = useContext(FormContext);
  return {
    value: (path === undefined ? fallback : form.values.get(path) ?? fallback) as T,
    disabled: !form.editable || path === undefined,
    update: (value: T) => { if (path !== undefined) form.update(path, value); },
  };
}

export function useBoundText(path: string | undefined, text: string) {
  const value = useContext(FormContext).values.get(path ?? "");
  return typeof value === "string" ? value : text;
}

type Field = Extract<A2uiRenderNode["component"], { component: "TextField" | "ChoicePicker" | "CheckBox" | "Slider" | "DateTimeInput" }>;

export function FormField({ component, path }: { component: Field; path: string | undefined }) {
  const field = useField(path, component.value);
  const theme = useTheme();
  const text = { color: theme.text };
  const fieldStyle = [styles.input, { borderColor: theme.border, backgroundColor: theme.background, ...text }];
  if (component.component === "TextField") {
    const number = component.variant === "number";
    const multiline = component.variant === "longText";
    return <View style={styles.field}>
      <Text style={text}>{component.label}</Text>
      <TextInput accessibilityLabel={component.label} testID={`a2ui-field-${component.id}`} value={String(field.value)}
        editable={!field.disabled} keyboardType={number ? (Platform.OS === "ios" ? "numbers-and-punctuation" : "numeric") : "default"}
        autoComplete="off" multiline={multiline} maxLength={4000} style={fieldStyle} onChangeText={field.update} />
    </View>;
  }
  if (component.component === "ChoicePicker") return <ChoicePicker component={component} path={path} />;
  if (component.component === "CheckBox") return <Checkable label={component.label} checked={field.value === true}
    disabled={field.disabled} onPress={() => field.update(!field.value)} />;
  if (component.component === "DateTimeInput") return <DateField component={component} path={path} />;
  const value = Number(field.value);
  const scale = Math.max(1, Math.abs(component.min ?? 0), Math.abs(component.max));
  return <View style={styles.field}>
    <Text style={text}>{component.label ?? "Select a value"} · {value}</Text>
    <Slider
      accessibilityLabel={component.label ?? "Select a value"} accessibilityValue={{ text: String(value) }}
      minimumValue={(component.min ?? 0) / scale} maximumValue={component.max / scale} value={value / scale}
      disabled={field.disabled} minimumTrackTintColor={theme.primary} maximumTrackTintColor={theme.border}
      thumbTintColor={theme.primary} style={styles.slider} onValueChange={(position) => field.update(position * scale)} />
  </View>;
}

function ChoicePicker({ component, path }: { component: Extract<Field, { component: "ChoicePicker" }>; path: string | undefined }) {
  const { value, update, disabled } = useField(path, component.value);
  const theme = useTheme();
  const [filter, setFilter] = useState("");
  const multiple = component.variant === "multipleSelection";
  const chips = component.displayStyle === "chips";
  return <View style={styles.field}>
    {!!component.label && <Text style={{ color: theme.text }}>{component.label}</Text>}
    {component.filterable && <TextInput accessibilityLabel={component.label ? `Filter ${component.label}` : "Filter options"}
      placeholder="Filter options" placeholderTextColor={theme.secondary} value={filter} onChangeText={setFilter} editable={!disabled}
      style={[styles.input, { color: theme.text, borderColor: theme.border }]} />}
    <View style={chips ? styles.chips : styles.field}>
      {component.options.filter(({ label }) => label.toLowerCase().includes(filter.trim().toLowerCase())).map((option) => {
        const checked = value.includes(option.value);
        return <Checkable key={option.value} label={option.label} checked={checked} disabled={disabled}
          role={multiple ? "checkbox" : "radio"} onPress={() => update(!multiple ? [option.value]
            : checked ? value.filter((entry) => entry !== option.value) : [...value, option.value])} />;
      })}
    </View>
  </View>;
}

function dateString(date: Date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((value, i) => String(value).padStart(i ? 2 : 4, "0")).join("-");
}

function timeString(date: Date) {
  return [date.getHours(), date.getMinutes()].map((value) => String(value).padStart(2, "0")).join(":");
}

function readDate(value: string | undefined, type: string) {
  if (!value) return undefined;
  const date = new Date(type === "time" ? `2000-01-01T${value}` : type === "date" ? `${value}T00:00` : value);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function DateField({ component, path }: { component: Extract<Field, { component: "DateTimeInput" }>; path: string | undefined }) {
  const field = useField(path, component.value);
  const theme = useTheme();
  const type = a2uiDateInputType(component);
  const label = component.label ?? (type === "datetime-local" ? "Date and time" : type === "date" ? "Date" : "Time");
  const [mode, setMode] = useState<"date" | "time">();
  const minimum = readDate(component.min, type);
  const maximum = readDate(component.max, type);
  const today = new Date();
  const current = readDate(field.value, type) ?? (type === "time" ? new Date(`2000-01-01T${timeString(today)}`) : today);
  const value = minimum && current < minimum ? minimum : maximum && current > maximum ? maximum : current;

  function choose(chosen: Date) {
    const next = new Date(value.getTime());
    if (mode === "date") next.setFullYear(chosen.getFullYear(), chosen.getMonth(), chosen.getDate());
    else next.setHours(chosen.getHours(), chosen.getMinutes(), 0, 0);
    const bounded = minimum && next < minimum ? minimum : maximum && next > maximum ? maximum : next;
    field.update(type === "date" ? dateString(bounded) : type === "time" ? timeString(bounded) : `${dateString(bounded)}T${timeString(bounded)}`);
    if (Platform.OS === "android") setMode(undefined);
  }

  return <View style={styles.field}>
    <Text style={{ color: theme.text }}>{label}{field.value ? ` · ${field.value}` : ""}</Text>
    <View style={styles.chips}>
      {type !== "time" && <Button label="Choose date" secondary disabled={field.disabled} onPress={() => setMode("date")} />}
      {type !== "date" && <Button label="Choose time" secondary disabled={field.disabled} onPress={() => setMode("time")} />}
      {field.value !== "" && <Button label="Clear" secondary disabled={field.disabled} onPress={() => { field.update(""); setMode(undefined); }} />}
    </View>
    {mode && !field.disabled && <>
      <DateTimePicker key={mode} value={value} mode={mode} disabled={field.disabled} display={Platform.OS === "ios" ? "spinner" : "default"}
        {...(mode === "date" && minimum ? { minimumDate: minimum } : {})}
        {...(mode === "date" && maximum ? { maximumDate: maximum } : {})}
        onValueChange={(_, chosen) => choose(chosen)} onDismiss={() => setMode(undefined)} />
      {Platform.OS === "ios" && <Button label="Done" onPress={() => setMode(undefined)} />}
    </>}
  </View>;
}

export function ActionButton({ component, children }: Pick<A2uiRenderNode, "children"> & {
  component: Extract<A2uiRenderNode["component"], { component: "Button" }>;
}) {
  const form = useContext(FormContext);
  const label = children[0]?.component;
  const theme = useTheme();
  if (label?.component !== "Text") return null;
  const primary = component.variant === "primary";
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled: !form.canSubmit }} disabled={!form.canSubmit}
    testID={`a2ui-action-${component.id}`} onPress={() => form.submit(component.id, component.action.event.name)}
    style={[styles.action, { borderColor: theme.border, borderWidth: component.variant === "borderless" ? 0 : 1,
      backgroundColor: primary ? theme.primary : theme.card, opacity: form.canSubmit ? 1 : 0.55 }]}>
    <Text style={{ color: primary ? theme.onPrimary : theme.text, fontWeight: "600" }}>{label.text}</Text>
  </Pressable>;
}

const styles = StyleSheet.create({
  field: { gap: 6 },
  input: { minHeight: 48, borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, fontSize: 16 },
  slider: { minHeight: 48, width: "100%" },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  action: { minHeight: 48, minWidth: 48, justifyContent: "center", alignItems: "center", borderRadius: 8, padding: 10 },
});
