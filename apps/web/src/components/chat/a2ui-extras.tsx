import { useEffect, useId, useState, type CSSProperties, type ReactNode } from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Popover } from "@base-ui/react/popover";
import { avatarInitials, avatarSizes, countdownText, ratingMarks, ringSizes, textOnHex, visualPage, watchCountdown } from "@ownbot/client-core";
import type { A2uiRenderComponent } from "@ownbot/contracts";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { a2uiAccent, useA2uiEvent, useFormField } from "./a2ui-form";

type Component<Name extends A2uiRenderComponent["component"]> = Extract<A2uiRenderComponent, { component: Name }>;
type IconView = (name: Component<"Icon">["name"]) => ReactNode;
type ImageSource = { artifactId?: string | undefined; url?: string | undefined };
const control = "border border-border px-2.5 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const statusColors = { online: "#16a34a", away: "#d97706", busy: "#dc2626", offline: "#6b7280" };

export function useVisualPages(length: number, pageSize?: number) {
  const [selected, select] = useState(0);
  return { ...visualPage(length, selected, pageSize), select };
}

export function Toggle({ component, path, icon }: { component: Component<"Toggle">; path: string | undefined; icon: IconView }) {
  const { value, update, disabled } = useFormField(path, component.value);
  const { label, variant, size, color } = component;
  const mark = value ? component.onIcon : component.offIcon;
  const accent = color ?? a2uiAccent;
  const scale = { sm: "min-h-7 text-xs", md: "min-h-9 text-sm", lg: "min-h-11 text-base" }[size];
  const name = label ?? "Toggle";
  if (variant === "checkbox") return <label className={`inline-flex items-center gap-2 self-start ${scale}`}>
    <input type="checkbox" aria-label={name} checked={value} disabled={disabled} onChange={() => update(!value)} style={{ accentColor: accent }} />
    {mark && icon(mark)}{label}
  </label>;
  if (variant === "pill") return <button type="button" role="switch" aria-label={name} aria-checked={value}
    disabled={disabled} onClick={() => update(!value)} className={`${control} ${scale} inline-flex items-center gap-2 self-start rounded-full`}
    style={value ? { borderColor: accent, color: accent, backgroundColor: "var(--muted)" } : undefined}>
    {mark && icon(mark)}{label ?? name} <span className="text-xs">{value ? "On" : "Off"}</span>
  </button>;
  const button = variant === "button";
  return <button type="button" role={button ? undefined : "switch"} aria-label={name} aria-pressed={button ? value : undefined}
    aria-checked={button ? undefined : value} disabled={disabled} onClick={() => update(!value)}
    className={`inline-flex items-center gap-2 self-start px-2 disabled:opacity-50 ${scale} ${button ? `${control} rounded-md` : ""}`}
    style={button && value ? { borderColor: accent, color: accent } : undefined}>
    {!button && <span aria-hidden="true" className={`inline-flex h-[1.4em] w-[2.6em] items-center p-[.15em] ${variant === "square" ? "rounded-none" : "rounded-full"} ${value ? "justify-end" : "justify-start bg-muted"}`}
      style={{ backgroundColor: value ? accent : undefined }}>
      <span className={`grid size-[1.1em] place-items-center bg-background ${variant === "square" ? "rounded-none" : "rounded-full"}`}>{mark && icon(mark)}</span>
    </span>}
    {button && mark && icon(mark)}{label ?? (button ? name : null)}
  </button>;
}

export function Segmented({ component, path, icon }: { component: Component<"SegmentedControl">; path: string | undefined; icon: IconView }) {
  const field = useFormField(path, component.value);
  const group = useId();
  const { variant, options, color } = component;
  const accent = color ?? a2uiAccent;
  return <div role="radiogroup" aria-label="Options" className={`inline-flex flex-wrap gap-1 ${variant === "boxed" ? "rounded-md border p-1" : ""}`}>
    {options.map((option) => <label key={option.value}
      className={`inline-flex cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-sm has-focus-visible:outline-2 has-disabled:opacity-50 ${variant === "pill" ? "rounded-full" : variant === "boxed" ? "rounded-sm" : "border-b-2 border-transparent"}`}
      style={field.value === option.value ? { color: accent, borderColor: accent, backgroundColor: variant === "underline" ? undefined : "var(--muted)" } : undefined}>
      <input className="sr-only" type="radio" name={group} disabled={field.disabled} checked={field.value === option.value}
        onChange={() => field.update(option.value)} />
      {option.icon && icon(option.icon)}{option.label}
    </label>)}
  </div>;
}

export function Rating({ component, path }: { component: Component<"Rating">; path: string | undefined }) {
  const field = useFormField(path, component.value);
  const max = component.max ?? 5;
  const mark = ratingMarks[component.shape];
  // Each mark holds one target, or two halves with allowHalf; picking the current value clears it.
  const parts = component.allowHalf ? 2 : 1;
  return <div className="space-y-1 text-sm">
    <div role={component.readOnly ? undefined : "radiogroup"} aria-label="Rating" className="flex flex-wrap gap-1 text-xl">
      {Array.from({ length: max }, (_, index) => <span key={index} className="relative text-muted-foreground">
        <span aria-hidden="true" className="opacity-50">{mark}</span>
        <span aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden"
          style={{ width: `${Math.min(1, Math.max(0, field.value - index)) * 100}%`, color: component.color ?? a2uiAccent }}>{mark}</span>
        {!component.readOnly && Array.from({ length: parts }, (_, part) => {
          const value = index + (part + 1) / parts;
          return <button key={part} type="button" role="radio" aria-checked={field.value === value} aria-label={`${value} / ${max}`}
            disabled={field.disabled} onClick={() => field.update(field.value === value ? 0 : value)}
            className="absolute inset-y-0 cursor-pointer rounded-sm focus-visible:outline-2 disabled:cursor-default"
            style={{ left: `${(part * 100) / parts}%`, width: `${100 / parts}%` }} />;
        })}
      </span>)}
    </div>
    <output aria-live="polite">{field.value} / {max}</output>
  </div>;
}

export function RadioCards({ component, path, icon, image }: {
  component: Component<"RadioCards">; path: string | undefined; icon: IconView; image: (source: ImageSource) => string | undefined;
}) {
  const field = useFormField(path, component.value);
  const group = useId();
  const values = Array.isArray(field.value) ? field.value : [field.value];
  const accent = component.color ?? a2uiAccent;
  return <div role={component.multiSelect ? "group" : "radiogroup"} aria-label="Options"
    className="grid gap-2" style={{ gridTemplateColumns: `repeat(${component.columns}, minmax(0, 1fr))` }}>
    {component.options.map(({ value, label, description, icon: name, imageUrl, artifactId }) => {
      const selected = values.includes(value);
      const src = image({ url: imageUrl, artifactId });
      return <label key={value} className="min-w-0 cursor-pointer space-y-1 rounded-lg border p-2 text-sm wrap-anywhere has-disabled:opacity-50"
        style={selected ? { borderColor: accent } : undefined}>
        {src && <img alt="" src={src} loading="lazy" className="aspect-video w-full rounded object-cover" />}
        <span className="flex flex-wrap items-center gap-1.5 font-medium">
          <input type={component.multiSelect ? "checkbox" : "radio"} name={group} checked={selected} disabled={field.disabled}
            style={{ accentColor: accent }} onChange={() => field.update(component.multiSelect
              ? selected ? values.filter((item) => item !== value) : [...values, value] : value)} />
          {name && icon(name)}{label}
        </span>
        {description && <span className="block text-muted-foreground">{description}</span>}
      </label>;
    })}
  </div>;
}

export function ColorPicker({ component, path }: { component: Component<"ColorPicker">; path: string | undefined }) {
  const field = useFormField(path, component.value);
  return <div role="group" aria-label="Color" className="flex flex-wrap items-center gap-2 text-sm">
    {(component.swatches ?? []).map((color, index) => <button key={index} type="button" aria-label={color}
      aria-pressed={field.value.toLowerCase() === color.toLowerCase()} disabled={field.disabled}
      className="size-8 rounded-md border border-border aria-pressed:outline-2 aria-pressed:outline-offset-2 aria-pressed:outline-ring"
      style={{ backgroundColor: color }} onClick={() => field.update(color)} />)}
    {component.allowCustom && <input type="color" aria-label="Custom color" value={field.value} disabled={field.disabled}
      onChange={(event) => field.update(event.currentTarget.value)} />}
    <output aria-label="Selected color">{field.value}</output>
  </div>;
}

export function Accordion({ component, children }: { component: Component<"Accordion">; children: ReactNode[] }) {
  const [selected, select] = useState<number[]>();
  const id = useId();
  const defaults = (component.defaultOpen ?? []).filter((index) => index < component.items.length);
  const open = selected ?? (component.allowMultiple ? defaults : defaults.slice(0, 1));
  return <div className="divide-y rounded-lg border border-border">
    {component.items.map(({ title }, index) => {
      const expanded = open.includes(index);
      return <div key={index}>
        <button type="button" className="flex w-full justify-between gap-2 px-3 py-2 text-left text-sm font-medium"
          aria-expanded={expanded} aria-controls={`${id}-${index}`} style={{ color: component.color }}
          onClick={() => select(expanded ? open.filter((item) => item !== index) : component.allowMultiple ? [...open, index] : [index])}>
          {title}<span aria-hidden="true">{expanded ? "−" : "+"}</span>
        </button>
        <div hidden={!expanded} id={`${id}-${index}`} className="px-3 pb-3">{children[index]}</div>
      </div>;
    })}
  </div>;
}

export function Tooltip({ component, children }: { component: Component<"Tooltip">; children: ReactNode }) {
  const id = useId();
  return <div className="group relative w-fit max-w-full" tabIndex={0} aria-describedby={id}>
    {children}<span id={id} role="tooltip" className="pointer-events-none absolute bottom-full left-0 z-10 hidden w-max max-w-56 rounded-md bg-popover px-2 py-1 text-sm text-popover-foreground shadow group-focus-within:block group-hover:block"
      style={{ color: component.color }}>{component.text}</span>
  </div>;
}

export function Overlay({ kind, trigger, label, children, theme, complexTrigger }: {
  kind: "Modal" | "Popover"; trigger: ReactNode; label: string; children: ReactNode; theme: CSSProperties | undefined; complexTrigger: boolean;
}) {
  const style = `${control} max-w-full rounded-md wrap-anywhere`;
  const launcher = {
    className: style, "aria-label": label,
    ...(complexTrigger ? { nativeButton: false, render: <div className="w-fit cursor-pointer" /> } : {}),
    children: complexTrigger ? <div inert className="pointer-events-none">{trigger}</div> : trigger,
  };
  if (kind === "Modal") return <Dialog>
    <DialogPrimitive.Trigger {...launcher} />
    <DialogContent style={theme} className="pt-12"><DialogTitle className="sr-only">{label}</DialogTitle>{children}</DialogContent>
  </Dialog>;
  return <Popover.Root>
    <Popover.Trigger {...launcher} />
    <Popover.Portal><Popover.Positioner sideOffset={6} className="z-50">
      <Popover.Popup style={theme} className="max-h-[70vh] w-max max-w-[min(24rem,90vw)] overflow-y-auto rounded-lg border bg-popover p-3 text-popover-foreground shadow-lg">
        <Popover.Title className="sr-only">{label}</Popover.Title>{children}
      </Popover.Popup>
    </Popover.Positioner></Popover.Portal>
  </Popover.Root>;
}

export function PageControls({ pages, dots, color }: { pages: ReturnType<typeof useVisualPages>; dots?: boolean | undefined; color?: string | undefined }) {
  const { page, total, select } = pages;
  if (total < 2) return null;
  return <div role="group" aria-label="Pages" className="mt-2 flex flex-wrap items-center gap-2 text-sm">
    <button type="button" className={control} disabled={page === 0} onClick={() => select(page - 1)}>Previous</button>
    <span aria-live="polite">{page + 1} / {total}</span>
    <button type="button" className={control} disabled={page === total - 1} onClick={() => select(page + 1)}>Next</button>
    {dots && Array.from({ length: total }, (_, index) => <button type="button" key={index} aria-label={`Go to page ${index + 1}`}
      aria-current={index === page ? "page" : undefined} className="grid size-6 place-items-center" onClick={() => select(index)}>
      <span className="size-2 rounded-full bg-muted-foreground" style={index === page ? { backgroundColor: color ?? a2uiAccent } : undefined} />
    </button>)}
  </div>;
}

export function Avatar({ avatar, src, groupColor }: { avatar: Omit<Component<"Avatar">, "id" | "component">; src: string | undefined; groupColor?: string | undefined }) {
  const [broken, setBroken] = useState<string>();
  const size = avatarSizes[avatar.size];
  const color = avatar.color ?? groupColor;
  return <span role="img" aria-label={avatar.status ? `${avatar.name}, ${avatar.status}` : avatar.name} title={avatar.name}
    className="relative inline-flex shrink-0 align-middle" style={{ width: size, height: size }}>
    <span className={`grid size-full place-items-center overflow-hidden bg-muted text-sm font-medium ${{ circle: "rounded-full", rounded: "rounded-lg", square: "" }[avatar.shape]}`}
      style={color ? { backgroundColor: color, color: textOnHex(color) } : undefined}>
      {src && broken !== src ? <img src={src} alt="" loading="lazy" className="size-full object-cover" onError={() => setBroken(src)} /> : avatarInitials(avatar.name)}
    </span>
    {avatar.status && <span className="absolute right-0 bottom-0 size-3 rounded-full border-2 border-background" style={{ backgroundColor: statusColors[avatar.status] }} />}
  </span>;
}

export function ProgressRing({ component }: { component: Component<"ProgressRing"> }) {
  const size = typeof component.size === "number" ? component.size : ringSizes[component.size];
  const width = component.thickness ?? 6;
  const radius = (size - width) / 2;
  return <figure className="inline-grid justify-items-center gap-1 text-sm" role="progressbar"
    aria-label={component.label} aria-valuenow={component.value} aria-valuemin={0} aria-valuemax={100}>
    <span className="relative grid place-items-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} aria-hidden="true" className="absolute -rotate-90">
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--muted)" strokeWidth={width} />
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={component.color ?? a2uiAccent} strokeWidth={width}
          pathLength={100} strokeDasharray={`${component.value} 100`} />
      </svg>
      <span className="text-xs tabular-nums">{component.value}%</span>
    </span>
    <figcaption>{component.label}</figcaption>
  </figure>;
}

export function Countdown({ component }: { component: Component<"Countdown"> }) {
  const end = Date.parse(component.target);
  const [now, setNow] = useState(Date.now);
  useEffect(() => watchCountdown(end, setNow), [end]);
  const text = countdownText(end - now, component.format, component.finishedText);
  return <div className="text-sm" style={{ color: component.color }}>{component.label && <span>{component.label} </span>}
    <time role="timer" dateTime={component.target} className="font-semibold tabular-nums">{text}</time>
  </div>;
}

export function Navigation({ component, icon }: { component: Component<"Breadcrumb" | "Menu">; icon: IconView }) {
  const action = useA2uiEvent(component.id);
  const breadcrumb = component.component === "Breadcrumb";
  return <nav aria-label={breadcrumb ? "Breadcrumb" : "Menu"}>
    <ol className={breadcrumb ? "flex flex-wrap items-center gap-2 text-sm" : "divide-y rounded-lg border border-border text-sm"}>
      {component.items.map((item, index) => {
        const label = <span className="inline-flex flex-wrap items-center gap-1.5">
          {"icon" in item && item.icon && icon(item.icon)}{item.label}
          {item.url && <span className="text-muted-foreground">({new URL(item.url).hostname})</span>}
        </span>;
        return <li key={index} className={breadcrumb ? "flex items-center gap-2" : "p-2"}>
          {breadcrumb && index > 0 && <span aria-hidden="true">/</span>}
          <div className="min-w-0 wrap-anywhere"
            style={{ color: item.color ?? component.color ?? (item.url || item.action ? "var(--a2ui-primary, inherit)" : undefined) }}>
            {item.url ? <a className="underline" href={item.url} target="_blank" rel="noopener noreferrer">{label}</a>
              : item.action ? <button className="underline disabled:opacity-50" type="button" disabled={action.disabled}
                onClick={() => action.send(item.action!.event.name)}>{label}</button>
                : <span aria-current={breadcrumb && index === component.items.length - 1 ? "page" : undefined}>{label}</span>}
            {"description" in item && item.description && <p className="text-muted-foreground">{item.description}</p>}
          </div>
        </li>;
      })}
    </ol>
  </nav>;
}
