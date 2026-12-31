import { createContext, useContext, useId, useRef, useState, type ReactNode } from "react";
import {
  A2uiActionRequestSchema, a2uiActionBindings, a2uiDateInputType, a2uiModelWithLocalEdits, editA2uiLocalModel, isLocalA2uiField,
  hasA2uiLocalFunctions, readA2uiChecklist, readA2uiLocalFormEdits, resolveA2uiLocalComposition, retainA2uiFormEdits, retainA2uiLocalEdits,
  type A2uiActionRequest, type A2uiActionValue, type A2uiComposition, type A2uiLocalAction, type A2uiLocalEdits, type A2uiRenderComponent, type A2uiRenderNode,
} from "@ownbot/contracts";
import { ApiError } from "../../lib/chat/surface-actions";
import { textOnHex } from "@ownbot/client-core";

type Props<Name extends A2uiRenderComponent["component"]> = Omit<A2uiRenderNode, "component"> & {
  component: Extract<A2uiRenderComponent, { component: Name }>;
};
export type SubmitSurfaceAction = (request: A2uiActionRequest) => Promise<void>;

const SurfaceFormContext = createContext({
  values: new Map<string, A2uiActionValue>(), disabled: true, localDisabled: true, eventDisabled: true,
  update: (_path: string, _value: A2uiActionValue) => {},
  invoke: (_id: string, _action: A2uiLocalAction) => {},
  saveCheck: (_id: string, _path: string, _checked: boolean) => {},
  dispatch: (_componentId: string, _actionId: string) => {},
});
const fieldClass = "block min-w-0 space-y-1 text-sm wrap-anywhere";
const inputClass = "block w-full min-w-0 rounded-md border border-border bg-background px-2 py-1.5 text-sm";

export const a2uiAccent = "var(--a2ui-primary, var(--primary))";

export function useFormField<Value extends string | string[] | number | boolean>(path: string | undefined, initialValue: Value) {
  const form = useContext(SurfaceFormContext);
  return {
    value: (path === undefined ? initialValue : form.values.get(path) ?? initialValue) as Value,
    disabled: form.disabled || path === undefined,
    update: (value: Value) => { if (path !== undefined) form.update(path, value); },
  };
}

export function useA2uiEvent(componentId: string) {
  const { eventDisabled, dispatch } = useContext(SurfaceFormContext);
  return { disabled: eventDisabled, send: (name: string) => dispatch(componentId, name) };
}

export function useA2uiBoundText(path: string | undefined, text: string) {
  const value = useContext(SurfaceFormContext).values.get(path ?? "");
  return typeof value === "string" ? value : text;
}

export function useA2uiCustomValue(path: string | undefined, initialValue: A2uiActionValue | undefined) {
  const form = useContext(SurfaceFormContext);
  return {
    value: path !== undefined && form.values.has(path) ? form.values.get(path) : initialValue,
    onValue: path === undefined || form.disabled ? undefined : (value: A2uiActionValue) => form.update(path, value),
  };
}

function ChoicePicker({ component, valuePath }: Props<"ChoicePicker">) {
  const { value, update, disabled } = useFormField(valuePath, component.value);
  const [filter, setFilter] = useState("");
  const name = useId();
  const multiple = component.variant === "multipleSelection";
  const chips = component.displayStyle === "chips";
  const query = filter.trim().toLowerCase();
  return <fieldset disabled={disabled} aria-label={component.label ? undefined : "Choose options"} className="min-w-0 space-y-2 text-sm">
    {component.label && <legend className="wrap-anywhere">{component.label}</legend>}
    {component.filterable && <input type="search" aria-label={component.label ? `Filter ${component.label}` : "Filter options"} className={inputClass} value={filter}
      onChange={(event) => setFilter(event.target.value)} />}
    <div className={chips ? "flex flex-wrap gap-2" : "space-y-1"}>
      {component.options.filter((option) => option.label.toLowerCase().includes(query)).map((option) =>
        <label key={option.value} className={chips ? "inline-flex items-center gap-1 rounded-full border border-border px-2 py-1" : "flex items-center gap-2"}>
          <input className="accent-primary" type={multiple ? "checkbox" : "radio"} name={name} value={option.value} checked={value.includes(option.value)}
            onChange={(event) => update(!multiple ? [option.value] : event.target.checked ? [...value, option.value] : value.filter((item) => item !== option.value))} />
          <span className="min-w-0 wrap-anywhere">{option.label}</span>
        </label>)}
    </div>
  </fieldset>;
}

export const a2uiFormRenderers = {
  TextField: ({ component, valuePath }: Props<"TextField">) => {
    const { value, update, disabled } = useFormField(valuePath, component.value);
    return <label className={fieldClass}>{component.label}
      {component.variant === "longText"
        ? <textarea className={inputClass} autoComplete="off" maxLength={4000} disabled={disabled} value={value} onChange={(e) => update(e.target.value)} />
        : <input className={inputClass} type={component.variant === "number" ? "number" : "text"} step="any" autoComplete="off" maxLength={4000}
            disabled={disabled} value={value} onChange={(e) => update(e.target.value)} />}
    </label>;
  },
  ChoicePicker,
  CheckBox: ({ component, valuePath }: Props<"CheckBox">) => {
    const { value, update, disabled } = useFormField(valuePath, component.value);
    const { saveCheck } = useContext(SurfaceFormContext);
    return <label className="flex items-center gap-2 text-sm wrap-anywhere">
      <input type="checkbox" className="accent-primary" disabled={disabled} checked={value} onChange={(e) => {
        update(e.target.checked);
        if (valuePath) saveCheck(component.id, valuePath, e.target.checked);
      }} />
      {component.label}
    </label>;
  },
  Slider: ({ component, valuePath }: Props<"Slider">) => {
    const { value, update, disabled } = useFormField(valuePath, component.value);
    return <label className={fieldClass}>{component.label} <span aria-hidden="true" className="text-muted-foreground">{value}</span>
      <input className="block w-full accent-primary" aria-label={component.label ? undefined : "Select a value"} type="range" min={component.min ?? 0} max={component.max} step="any"
        disabled={disabled} value={value} onChange={(e) => update(e.target.valueAsNumber)} />
    </label>;
  },
  DateTimeInput: ({ component, valuePath }: Props<"DateTimeInput">) => {
    const { value, update, disabled } = useFormField(valuePath, component.value);
    const type = a2uiDateInputType(component);
    return <label className={fieldClass}>{component.label}
      <input className={inputClass} aria-label={component.label ? undefined : type === "date" ? "Date" : type === "time" ? "Time" : "Date and time"}
        type={type} autoComplete="off" min={component.min} max={component.max}
        disabled={disabled} value={value} onChange={(e) => update(e.target.value)} />
    </label>;
  },
  Button: ({ component, children }: Props<"Button">) => {
    const { localDisabled, eventDisabled, invoke, dispatch } = useContext(SurfaceFormContext);
    const { action } = component;
    const disabled = "functionCall" in action ? localDisabled : eventDisabled;
    const label = children[0]?.component;
    if (label?.component !== "Text") return null;
    const appearance = component.variant === "primary" ? "bg-primary text-primary-foreground"
      : component.variant === "borderless" ? "hover:bg-muted" : "border border-border hover:bg-muted";
    const fill = component.variant === "primary";
    const color = component.color ?? label.color;
    return <button type="button" disabled={disabled} className={`rounded-md px-3 py-1.5 text-sm wrap-anywhere disabled:opacity-50 ${appearance}`}
      style={fill ? { backgroundColor: component.color ?? a2uiAccent,
        color: label.color ?? (component.color ? textOnHex(component.color) : "var(--a2ui-on-primary, var(--primary-foreground))") }
        : { color: color ?? "var(--a2ui-primary, currentColor)", borderColor: component.color }}
      onClick={(event) => {
        if ("functionCall" in action) invoke(component.id, action.functionCall);
        else if (event.detail <= 1) dispatch(component.id, action.event.name);
      }}>{label.text}</button>;
  },
};

function actionError(error: unknown) {
  const body = error instanceof ApiError ? error.body : undefined;
  const code = body && typeof body === "object" && "error" in body ? body.error : undefined;
  switch (code) {
    case "stale_surface": return "This form is out of date. Reload the chat to get the latest version.";
    case "not_found": case "thread_archived": case "bot_archived": return "This form is no longer available.";
    case "thread_busy": return "Wait for the current turn to finish, then try again.";
    case "interrupt_pending": return "Answer the pending request, then try again.";
    case "invalid_action_values": case "invalid_body": return "Check the form values and try again.";
    default: return "Could not send the action. Try again.";
  }
}

export function SurfaceComposition({ input, root, children, revision, preview, submitAction, viewer, threadId, surfaceId }: {
  input: A2uiComposition; root: A2uiRenderNode; children: (root: A2uiRenderNode) => ReactNode;
  revision: number; preview: boolean; viewer?: string | undefined; threadId?: string | undefined; surfaceId: string; submitAction: SubmitSurfaceAction | undefined;
}) {
  const storageKey = (id: string, path: string) => `ownbot:visual-check:${JSON.stringify([viewer, threadId, surfaceId, id, path])}`;
  const scope = !preview && viewer && threadId ? storageKey("", "") : undefined;
  const storedChecks = () => !scope ? new Map<string, A2uiActionValue>() : readA2uiChecklist(input, root, (id, path) => {
    try {
      const stored = localStorage.getItem(storageKey(id, path));
      return stored === null ? undefined : stored === "1";
    } catch { return undefined; }
  });
  const [edits, setEdits] = useState(() => ({
    revision, root, scope, values: storedChecks(), sent: new Set<string>(),
    localEdits: new Map() as A2uiLocalEdits,
  }));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  let { values, localEdits } = edits;
  if (edits.revision !== revision || edits.scope !== scope) {
    // A sent value stays on screen until the bot's next update, then the bot's data shows.
    const sameScope = !edits.scope || edits.scope === scope;
    const retained = sameScope ? retainA2uiFormEdits(edits.root, root, new Map([...values].filter(([path]) => !edits.sent.has(path)))) : [];
    values = new Map([...storedChecks(), ...retained]);
    localEdits = sameScope ? retainA2uiLocalEdits(input, localEdits, edits.sent, edits.root, root) : new Map();
    setEdits({ revision, root, scope, values, sent: new Set(), localEdits });
    setError(undefined);
  }
  const local = !preview && hasA2uiLocalFunctions(input);
  const rendered = local ? resolveA2uiLocalComposition(input, a2uiModelWithLocalEdits(input.data, values, localEdits)) ?? root : root;
  if (localEdits.size) values = readA2uiLocalFormEdits(root, rendered, values);
  const inFlight = useRef(false);
  const attempt = useRef<{ payload: string; key: string } | undefined>(undefined);

  async function dispatch(componentId: string, actionId: string) {
    if (!submitAction || inFlight.current) return;
    const sent = a2uiActionBindings(input, componentId, actionId).filter(({ path }) => values.has(path));
    const fields = sent.map(({ key, path }) => [key, values.get(path)]);
    const action = { componentId, actionId, revision, values: Object.fromEntries(fields) };
    const payload = JSON.stringify(action);
    const key = attempt.current?.payload === payload ? attempt.current.key : crypto.randomUUID();
    const request = A2uiActionRequestSchema.safeParse({ ...action, idempotencyKey: key });
    if (!request.success) { setError("Check the form values and try again."); return; }
    attempt.current = { payload, key };
    inFlight.current = true;
    setPending(true);
    setError(undefined);
    try {
      await submitAction(request.data);
      attempt.current = undefined;
      setEdits((previous) => previous.revision === revision
        ? { ...previous, sent: new Set([...previous.sent, ...sent.map(({ path }) => path)]) } : previous);
    } catch (cause) {
      setError(actionError(cause));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return <SurfaceFormContext.Provider value={{
    values, disabled: preview || pending, localDisabled: !local || pending, eventDisabled: !submitAction || pending,
    update: (path, value) => setEdits((previous) => ({
      ...previous, values: new Map(previous.values).set(path, value),
      localEdits: new Map([...previous.localEdits].filter(([key]) => key !== path)),
      sent: new Set([...previous.sent].filter((entry) => entry !== path)),
    })),
    invoke: (componentId, action) => setEdits((previous) => {
      const model = a2uiModelWithLocalEdits(input.data, previous.values, previous.localEdits);
      const localEdits = editA2uiLocalModel(model, previous.localEdits, componentId, action);
      return localEdits === previous.localEdits ? previous : { ...previous, localEdits };
    }),
    saveCheck: (id, path, checked) => {
      if (!scope || !isLocalA2uiField(input, path)) return;
      try { localStorage.setItem(storageKey(id, path), checked ? "1" : "0"); } catch { /* The check remains in memory. */ }
    },
    dispatch: (componentId, actionId) => { void dispatch(componentId, actionId); },
  }}>
    {children(rendered)}
    {pending && <p role="status" className="mt-2 text-sm">Sending to the bot…</p>}
    {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
  </SurfaceFormContext.Provider>;
}
