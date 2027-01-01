import DateTimePicker from "@react-native-community/datetimepicker";
import Slider from "@react-native-community/slider";
import {
  a2uiDateInputType, a2uiModelWithEdits, hasA2uiLocalFunctions, isLocalA2uiField, readA2uiChecklist, readA2uiLocalFormEdits, resolveA2uiLocalComposition,
  type A2uiActionRequest, type A2uiActionValue, type A2uiComposition, type A2uiLocalAction, type A2uiRenderNode,
} from "@ownbot/contracts";
import { uuid } from "expo";
import * as SecureStore from "expo-secure-store";
import { createContext, useContext, useLayoutEffect, useMemo, useReducer, useState, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { Text, TextInput } from "../shared/text";
import { useTheme } from "../../lib/appearance/theme";
import type { SurfaceForm } from "../../lib/content/form-state";
import { Button } from "../shared/button";
import { Checkable } from "./checkable";
import { textOnHex } from "@ownbot/client-core";
import { useVisualScope } from "./visual-scope";

const input = "min-h-12 rounded-xl border border-border bg-card px-2.5 py-2 text-base text-foreground";
const chips = "flex-row flex-wrap gap-2";

const FormContext = createContext({
  values: new Map<string, A2uiActionValue>(), editable: false, canSubmit: false, canInvoke: false,
  update: (_path: string, _value: A2uiActionValue) => {},
  invoke: (_id: string, _action: A2uiLocalAction) => {},
  saveCheck: (_id: string, _path: string, _checked: boolean) => {},
  submit: (_componentId: string, _actionId: string) => {},
});

export function SurfaceComposition({ input, root, revision, preview, form, editable, submit, children, storageScope }: {
  input: A2uiComposition; root: A2uiRenderNode; revision: number; preview: boolean; editable: boolean;
  storageScope?: string | undefined; form: SurfaceForm; submit: ((request: A2uiActionRequest) => Promise<void>) | undefined; children: (root: A2uiRenderNode) => ReactNode;
}) {
  const storageKey = (id: string, path: string) => `visual-check.${uuid.v5(JSON.stringify([storageScope, id, path]), "dacf1bfd-a534-4475-b231-7be6da461755")}`;
  const version = useMemo(() => ({ root, revision, preview }), [preview, revision, root]);
  const [values, setValues] = useState(() => new Map<string, A2uiActionValue>());
  const [error, setError] = useState<string>();
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => {
    const checks = storageScope && !preview ? readA2uiChecklist(input, root, (id, path) => {
      try {
        const stored = SecureStore.getItem(storageKey(id, path));
        return stored === null ? undefined : stored === "1";
      } catch { return undefined; }
    }) : undefined;
    setValues(form.reconcile(version, input, checks));
  }, [form, version, input, storageScope]);
  useLayoutEffect(() => setError(undefined), [revision]);
  const pending = form.isPending();
  const enabled = editable && !pending;
  const canInvoke = !preview && hasA2uiLocalFunctions(input);
  const localData = form.localData(input, revision);
  const rendered = canInvoke ? resolveA2uiLocalComposition(input, localData ?? a2uiModelWithEdits(input.data, values)) ?? root : root;
  const formValues = localData ? readA2uiLocalFormEdits(root, rendered, values) : values;

  return <FormContext.Provider value={{
    values: formValues, editable: !preview && !pending,
    canSubmit: enabled && !!submit, canInvoke: canInvoke && !pending,
    update: (path, value) => { if (!form.isPending()) setValues(form.edit(path, value)); },
    invoke: (id, action) => { if (form.invokeLocal(input, version, id, action)) refresh(); },
    saveCheck: (id, path, checked) => {
      if (!storageScope || !isLocalA2uiField(input, path)) return;
      try { SecureStore.setItem(storageKey(id, path), checked ? "1" : "0"); } catch { /* The check remains in memory. */ }
    },
    submit: (id, action) => {
      if (!enabled || !submit) return;
      setError(undefined);
      void form.submit(input, version, id, action, uuid.v4, submit, refresh, formValues).catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Could not send the action. Try again.");
      });
    },
  }}>
    {children(rendered)}
    {pending && <Text accessibilityLiveRegion="polite" className="text-muted-foreground">Sending to the bot…</Text>}
    {error && <Text accessibilityRole="alert" className="text-destructive">{error}</Text>}
  </FormContext.Provider>;
}

export function useField<T extends A2uiActionValue>(path: string | undefined, fallback: T) {
  const form = useContext(FormContext);
  return {
    value: (path === undefined ? fallback : form.values.get(path) ?? fallback) as T,
    disabled: !form.editable || path === undefined,
    update: (value: T) => { if (path !== undefined) form.update(path, value); },
  };
}

export function useSurfaceEvent(componentId: string) {
  const form = useContext(FormContext);
  return { disabled: !form.canSubmit, send: (name: string) => form.submit(componentId, name) };
}

export function useCustomValue(path: string | undefined, fallback: A2uiActionValue | undefined) {
  const form = useContext(FormContext);
  return {
    value: path !== undefined && form.values.has(path) ? form.values.get(path) : fallback,
    onValue: path === undefined || !form.editable ? undefined : (value: A2uiActionValue) => form.update(path, value),
  };
}

export function useBoundText(path: string | undefined, text: string) {
  const value = useContext(FormContext).values.get(path ?? "");
  return typeof value === "string" ? value : text;
}

type Field = Extract<A2uiRenderNode["component"], { component: "TextField" | "ChoicePicker" | "CheckBox" | "Slider" | "DateTimeInput" }>;

export function FormField({ component, path }: { component: Field; path: string | undefined }) {
  const field = useField(path, component.value);
  const { saveCheck } = useContext(FormContext);
  const theme = useTheme();
  if (component.component === "TextField") {
    const number = component.variant === "number";
    const multiline = component.variant === "longText";
    return <View className="gap-1.5">
      <Text className="text-foreground">{component.label}</Text>
      <TextInput accessibilityLabel={component.label} testID={`a2ui-field-${component.id}`} value={String(field.value)}
        editable={!field.disabled} keyboardType={number ? (Platform.OS === "ios" ? "numbers-and-punctuation" : "numeric") : "default"}
        autoComplete="off" multiline={multiline} maxLength={4000} className={input} onChangeText={field.update} />
    </View>;
  }
  if (component.component === "ChoicePicker") return <ChoicePicker component={component} path={path} />;
  if (component.component === "CheckBox") return <Checkable label={component.label} checked={field.value === true}
    disabled={field.disabled} onPress={() => {
      const checked = !field.value;
      field.update(checked);
      if (path) saveCheck(component.id, path, checked);
    }} />;
  if (component.component === "DateTimeInput") return <DateField component={component} path={path} />;
  const value = Number(field.value);
  const scale = Math.max(1, Math.abs(component.min ?? 0), Math.abs(component.max));
  return <View className="gap-1.5">
    <Text className="text-foreground">{component.label ?? "Select a value"} · {value}</Text>
    <Slider
      accessibilityLabel={component.label ?? "Select a value"} accessibilityValue={{ text: String(value) }}
      minimumValue={(component.min ?? 0) / scale} maximumValue={component.max / scale} value={value / scale}
      disabled={field.disabled} minimumTrackTintColor={theme.primary} maximumTrackTintColor={theme.border}
      thumbTintColor={theme.primary} style={{ width: "100%", minHeight: 48 }} onValueChange={(position) => field.update(position * scale)} />
  </View>;
}

function ChoicePicker({ component, path }: { component: Extract<Field, { component: "ChoicePicker" }>; path: string | undefined }) {
  const { value, update, disabled } = useField(path, component.value);
  const [filter, setFilter] = useState("");
  const multiple = component.variant === "multipleSelection";
  return <View className="gap-1.5">
    {!!component.label && <Text className="text-foreground">{component.label}</Text>}
    {component.filterable && <TextInput accessibilityLabel={component.label ? `Filter ${component.label}` : "Filter options"}
      placeholder="Filter options" placeholderTextColorClassName="accent-muted-foreground" value={filter} onChangeText={setFilter} editable={!disabled}
      className={input} />}
    <View className={component.displayStyle === "chips" ? chips : "gap-1.5"}>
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

  return <View className="gap-1.5">
    <Text className="text-foreground">{label}{field.value ? ` · ${field.value}` : ""}</Text>
    <View className={chips}>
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
  const { primary: surfacePrimary } = useVisualScope();
  const label = children[0]?.component;
  if (label?.component !== "Text") return null;
  const primary = component.variant === "primary";
  const color = component.color ?? surfacePrimary;
  const { action } = component;
  const disabled = "functionCall" in action ? !form.canInvoke : !form.canSubmit;
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled}
    testID={`a2ui-action-${component.id}`} onPress={() => {
      if ("functionCall" in action) form.invoke(component.id, action.functionCall);
      else form.submit(component.id, action.event.name);
    }}
    style={primary ? { backgroundColor: color } : { borderColor: component.color }}
    className={`min-h-12 min-w-12 items-center justify-center rounded-lg p-2.5 active:opacity-80 disabled:opacity-50 ${
      component.variant === "borderless" ? "" : "border border-border"} ${primary ? "bg-primary" : "bg-card"}`}>
    <Text className={`font-semibold ${primary ? "text-primary-foreground" : "text-foreground"}`}
      style={{ color: label.color ?? (color && primary ? textOnHex(color) : color) }}>{label.text}</Text>
  </Pressable>;
}
