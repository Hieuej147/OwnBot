import { createContext, lazy, Suspense, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentType, type CSSProperties, type ReactNode } from "react";
import { Tabs } from "@base-ui/react/tabs";
import {
  IconAlertTriangle, IconArrowDown, IconArrowRight, IconArrowUp, IconBell, IconCalendar, IconChartBar,
  IconCheck, IconClock, IconCurrencyDollar, IconFile, IconFolder, IconHeart, IconHome, IconInfoCircle,
  IconLink, IconLock, IconMail, IconMap, IconMinus, IconPackage, IconPhone, IconSearch, IconSettings,
  IconShoppingCart, IconStar, IconTruck, IconUser, IconUsers, IconX,
} from "@tabler/icons-react";
import { applyA2uiOperations, convertSurfaceToUISpec } from "@assistant-ui/generative-ui/a2ui";
import {
  a2uiCatalog, a2uiDisplayTitle, a2uiMediaSource, comparisonColumns, readA2uiPreviewInput, readA2uiSurfaceInput, resolveA2uiComposition,
  type A2uiMediaResolution, type A2uiFlow, type A2uiImage, type A2uiImageGallery, type A2uiPreviewSurface, type A2uiRenderComponent, type A2uiRenderNode, type A2uiSurface,
} from "@ownbot/contracts";
import { layoutFlow, textOnHex, videoEmbedUrl } from "@ownbot/client-core";
import { artifactContentUrl, loadModelArtifact } from "../../lib/chat/artifacts";
import { a2uiAccent, a2uiFormRenderers, SurfaceComposition, useA2uiBoundText, useA2uiCustomValue, type SubmitSurfaceAction } from "./a2ui-form";
import { Accordion, Avatar, ColorPicker, Countdown, Navigation, Overlay, PageControls, ProgressRing, RadioCards, Rating, Segmented, Toggle, Tooltip, useVisualPages } from "./a2ui-extras";
import { useNearViewport } from "../../lib/chat/use-near-viewport";
import { useRecentPage } from "../../lib/chat/use-recent-page";
import DataTable from "./a2ui-table";
import { ChatCodeBlock } from "./code-block";
import { HtmlFrame } from "./html-frame";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { Button } from "../ui/button";
import { ToolRenderBoundary } from "./tool-boundary";
import { PageReplyContext } from "./page-reply";
import { VisualFallback } from "./visual-fallback";

const MediaContext = createContext<{ resolutions?: A2uiMediaResolution[] | undefined; preview: boolean }>({ preview: false });
const PrimaryContext = createContext<string | undefined>(undefined);
const primaryStyle = (color: string | undefined) => color
  ? { "--a2ui-primary": color, "--a2ui-on-primary": textOnHex(color) } as CSSProperties : undefined;

function MediaPlaceholder({ title, alt }: { title?: string | undefined; alt?: string | undefined }) {
  const { preview } = useContext(MediaContext);
  return <div className="text-sm text-muted-foreground">
    {title && <p>{title}</p>}
    {alt && <p>{alt}</p>}
    {preview ? <div role="status" aria-label="Loading media" className="mt-1 h-24 w-full animate-pulse rounded-md bg-muted" />
      : <p>Could not load this media</p>}
  </div>;
}

const ChartPlot = lazy(() => import("./a2ui-chart"));

type Comparison = ReturnType<typeof a2uiCatalog.comparison.data.parse>;
type Chart = ReturnType<typeof a2uiCatalog.chart.data.parse>;
type Stats = ReturnType<typeof a2uiCatalog.stats.data.parse>;
type Itinerary = ReturnType<typeof a2uiCatalog.itinerary.data.parse>;

/**
 * A picture the bot shows: on its own it takes the card's width, beside a row or a stop it stays a
 * thumbnail. Either opens larger in a dialog.
 */
function SurfaceImage({ image, src, fill }: { image: A2uiImage; src: string; fill: boolean }) {
  const [broken, setBroken] = useState(false);
  const [open, setOpen] = useState(false);
  if (broken) return <MediaPlaceholder alt={image.alt} />;
  return <>
    <button type="button" aria-label={`View larger: ${image.alt}`} onClick={() => setOpen(true)}
      className={`mt-1 block cursor-zoom-in rounded-md focus-visible:outline-2 focus-visible:outline-ring ${fill ? "w-full" : "max-w-full"}`}>
      <img src={src} alt={image.alt} loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)}
        className={fill ? "max-h-[30rem] w-full rounded-md object-contain" : "max-h-48 max-w-full rounded-md object-contain"} />
    </button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-[min(94vw,64rem)] items-center p-3 pt-12">
        <DialogTitle className="sr-only">{image.alt}</DialogTitle>
        <img src={src} alt={image.alt} referrerPolicy="no-referrer" className="max-h-[78svh] max-w-full rounded-md object-contain" />
      </DialogContent>
    </Dialog>
  </>;
}

function Media({ image, link, fill = false }: { image?: A2uiImage | undefined; link?: { label: string; url: string } | undefined; fill?: boolean }) {
  const { resolutions } = useContext(MediaContext);
  const { artifactId, source } = a2uiMediaSource(resolutions, "image", image ?? {});
  const src = artifactId && artifactContentUrl(artifactId, true);
  return <>
    {image && (src ? <SurfaceImage key={src} image={image} src={src} fill={fill} /> : <MediaPlaceholder alt={image.alt} />)}
    {source && source.url !== link?.url && <SurfaceLink {...source} className="mt-1 block text-sm underline" />}
    {link && <SurfaceLink {...link} className="mt-1 block break-words text-sm font-normal underline underline-offset-2" />}
  </>;
}

function SurfaceLink({ label, url, className, color }: { label: string; url: string; className: string; color?: string | undefined }) {
  return <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"
    className={`${className} focus-visible:outline-2 focus-visible:outline-ring`} style={{ color }}>
    {label} <span className="text-muted-foreground">({new URL(url).hostname})</span>
  </a>;
}

function FlowView({ data }: { data: A2uiFlow }) {
  const viewport = useRef<HTMLDivElement>(null);
  const [availableWidth, setAvailableWidth] = useState<number>();
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    setAvailableWidth(element.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setAvailableWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const flow = layoutFlow(data, availableWidth);
  const scroll = availableWidth !== undefined && flow.width > availableWidth;
  return <div className="min-w-0 space-y-2 text-sm">
    <div ref={viewport} role="region" aria-label={data.title} tabIndex={0}
      className={`w-full min-w-0 rounded-lg focus-visible:outline-2 focus-visible:outline-ring ${scroll ? "overflow-x-auto" : ""}`}>
      <div aria-hidden="true" className="relative" style={{ width: flow.width, height: flow.height }}>
        <svg width={flow.width} height={flow.height} className="absolute inset-0">
          {flow.edges.map((edge, index) => <path key={index} d={edge.path} className="fill-none stroke-muted-foreground" strokeWidth={1.5} />)}
        </svg>
        {flow.nodes.map(({ id, x, y, label, kind, group }) => <div key={id}
          className="absolute flex flex-col justify-center overflow-hidden rounded-lg border border-border bg-card p-2 text-center text-card-foreground"
          style={{ left: x, top: y, width: flow.nodeWidth, height: flow.nodeHeight }}>
          <span className="line-clamp-2 font-medium wrap-anywhere">{label}</span>
          {(kind || group) && <span className="truncate text-xs text-muted-foreground">{[kind, group].filter(Boolean).join(" · ")}</span>}
        </div>)}
        {flow.edges.map(({ pill }, index) => pill && <span key={index}
          className="absolute flex items-center justify-center rounded-full border border-border bg-background text-center text-[12px] leading-[14px] whitespace-pre"
          style={{ left: pill.x, top: pill.y, width: pill.width, height: pill.height }}>{pill.text}</span>)}
      </div>
    </div>
    {flow.edges.some((edge) => edge.legendNumber !== undefined) && <ul className="space-y-1 wrap-anywhere">
      {flow.edges.map(({ label, legendNumber }, index) => legendNumber !== undefined && <li key={index}>{legendNumber}. {label}</li>)}
    </ul>}
    <p className="sr-only">{flow.nodes.map(({ label, kind, group }) => [label, kind, group].filter(Boolean).join(", ")).join(". ")}
      {flow.edges.map((edge) => ` ${edge.from} to ${edge.to}${edge.label ? `, ${edge.label}` : ""}.`)}</p>
    <details className="wrap-anywhere">
      <summary className="cursor-pointer focus-visible:outline-2 focus-visible:outline-ring">Diagram as text</summary>
      <ul role="list" className="mt-2 list-disc space-y-1 pl-5">
        {flow.nodes.map(({ id, label, kind, group }) => <li key={id}>{[label, kind, group].filter(Boolean).join(" · ")}</li>)}
      </ul>
      {flow.edges.length > 0 && <ol role="list" className="mt-2 list-decimal space-y-1 pl-5">
        {flow.edges.map((edge, index) => <li key={index}>{edge.from} → {edge.to}{edge.label ? ` (${edge.label})` : ""}</li>)}
      </ol>}
    </details>
  </div>;
}

function ImageGallery({ data }: { data: A2uiImageGallery }) {
  const [selected, setSelected] = useState(0);
  const index = Math.min(selected, data.items.length - 1);
  const { caption, source, ...image } = data.items[index]!;
  return <TitledBlock title={data.title}>
    <figure className="min-w-0">
      <Media image={image} link={source} fill />
      <figcaption className="mt-1 text-sm wrap-anywhere">{caption}</figcaption>
    </figure>
    {data.items.length > 1 && <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" aria-label="Previous image" disabled={index === 0} onClick={() => setSelected(index - 1)}>Previous</Button>
      <span role="status" className="text-sm text-muted-foreground">{index + 1} of {data.items.length}</span>
      <Button size="sm" variant="outline" aria-label="Next image" disabled={index === data.items.length - 1}
        onClick={() => setSelected(index + 1)}>Next</Button>
    </div>}
  </TitledBlock>;
}

function ComparisonView({ data, pageSize }: { data: Comparison; pageSize?: number | undefined }) {
  return <DataTable title={data.title} columns={comparisonColumns(data)} rows={data.items} pageSize={pageSize} renderRow={(index, position) => {
    const item = data.items[index]!;
    return <tr key={index} data-row={index} aria-rowindex={position + 2}>
      <th scope="row" className="border-t border-border px-3 py-2 align-top font-medium wrap-anywhere">{item.label}<Media {...item} /></th>
      {item.values.map((value, column) => <td key={column} className="border-t border-border whitespace-pre-wrap px-3 py-2 align-top wrap-anywhere">{value.trim()}</td>)}
    </tr>;
  }} />;
}

function ChartView({ data }: { data: Chart }) {
  const unit = data.kind !== "scatter" && data.unit ? ` (${data.unit})` : "";
  const { columns, rows } = data.kind === "scatter"
    ? { columns: ["Series", data.xLabel ?? "X", data.yLabel ?? "Y"], rows: data.series.flatMap(({ label, points }) => points.map(({ x, y }) => ({ label, values: [x, y] }))) }
    : data.kind === "pie"
    ? { columns: ["Category", `Value${unit}`], rows: data.slices.map(({ label, value }) => ({ label, values: [value] })) }
    : data.kind === "combo"
    ? { columns: ["Category", ...data.series.map(({ label, axis }) => `${label}${axis === "secondary" ? ` (${data.secondaryUnit ?? "right axis"})` : unit}`)], rows: data.points }
    : { columns: ["Category", ...data.series.map((label) => `${label}${unit}`)], rows: data.points };
  return <>
    {rows.length > 0 && <ToolRenderBoundary name="Chart" resetKey={data}
      fallback={<VisualFallback title={data.title} />}>
      <Suspense fallback={<div aria-hidden="true" className="min-h-48" />}><ChartPlot chart={data} /></Suspense>
    </ToolRenderBoundary>}
    <details>
      <summary className="cursor-pointer text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">Data</summary>
      <DataTable title={data.title} columns={columns} rows={rows} renderRow={(index, position) => <tr key={index} data-row={index} aria-rowindex={position + 2}>
        <th scope="row" className="border-t border-border px-3 py-2 font-medium wrap-anywhere">{rows[index]!.label}</th>
        {rows[index]!.values.map((value, column) => <td key={column} className="border-t border-border px-3 py-2 tabular-nums wrap-anywhere">{value}</td>)}
      </tr>} />
    </details>
  </>;
}

const changeArrows = { up: IconArrowUp, down: IconArrowDown, flat: IconArrowRight };
const changeTones = {
  good: { style: "text-green-700 dark:text-green-400", Icon: IconCheck },
  bad: { style: "text-destructive", Icon: IconX },
  neutral: { style: "text-muted-foreground", Icon: IconMinus },
};
const changeLabels = { up: "Increase", down: "Decrease", flat: "No change" };

function Trend({ values }: { values: number[] }) {
  const scale = Math.max(...values.map(Math.abs)) || 1;
  const scaled = values.map((value) => value / scale);
  const min = Math.min(...scaled);
  const range = Math.max(...scaled) - min;
  const points = scaled.map((value, index) => `${1 + 62 * index / (values.length - 1)},${range ? 19 - 18 * (value - min) / range : 10}`).join(" ");
  return <svg role="img" aria-label={`Trend from ${values[0]} to ${values.at(-1)}`} viewBox="0 0 64 20" className="h-5 w-16 max-w-full text-muted-foreground">
    <polyline points={points} fill="none" stroke="currentColor" strokeWidth={1.5} />
  </svg>;
}

function StatsView({ data }: { data: Stats }) {
  return <>
    <Media {...data} />
    <div className="@container/stats"><dl className="grid grid-cols-1 gap-2 @min-[420px]/stats:grid-cols-2">
      {data.items.map(({ label, value, detail, change, trend }, index) => {
        const Arrow = change && changeArrows[change.direction];
        const tone = change && changeTones[change.tone];
        return <div key={index} className="min-w-0 rounded-lg border border-border bg-muted/40 p-3">
          <dt className="break-words text-sm text-muted-foreground">{label}</dt>
          <dd className="break-words text-xl font-semibold tabular-nums">{value}</dd>
          {(change || trend) && <dd className="mt-1 flex flex-wrap items-center gap-2">
            {change && Arrow && tone && <span className={`inline-flex min-w-0 items-center gap-1 text-sm wrap-anywhere ${tone.style}`}>
              <Arrow aria-hidden="true" className="size-4 shrink-0" />
              <span className="sr-only">{changeLabels[change.direction]}, {change.tone}: </span>{change.value}
              <tone.Icon aria-hidden="true" className="size-3.5 shrink-0" />
            </span>}
            {trend && <Trend values={trend} />}
          </dd>}
          {detail && <dd className="mt-1 whitespace-pre-wrap break-words text-sm text-muted-foreground">{detail}</dd>}
        </div>;
      })}
    </dl></div>
  </>;
}

function ItineraryView({ data }: { data: Itinerary }) {
  return <ol className="space-y-3 border-l border-border pl-4">
    {data.stops.map((stop, index) => <li key={index} className="break-words">
      <p className="text-xs font-medium text-muted-foreground">{stop.time}</p>
      <p className="text-sm font-medium">{stop.label}</p>
      {stop.detail && <p className="whitespace-pre-wrap text-sm">{stop.detail}</p>}
      <Media {...stop} />
    </li>)}
  </ol>;
}

const alignments = { start: "items-start", center: "items-center", end: "items-end", stretch: "items-stretch" };
const justifications = {
  start: "justify-start", center: "justify-center", end: "justify-end",
  spaceBetween: "justify-between", spaceAround: "justify-around", spaceEvenly: "justify-evenly",
};
const gaps = { none: "gap-0", small: "gap-2", medium: "gap-3", large: "gap-5" };
const paddings = { none: "p-0", small: "p-2", medium: "p-3", large: "p-5" };
const weights = ["", "flex-[1_1_0%]", "flex-[2_1_0%]", "flex-[3_1_0%]", "flex-[4_1_0%]", "flex-[5_1_0%]", "flex-[6_1_0%]",
  "flex-[7_1_0%]", "flex-[8_1_0%]", "flex-[9_1_0%]", "flex-[10_1_0%]", "flex-[11_1_0%]", "flex-[12_1_0%]"];
const gridColumns = ["", "[--a2ui-grid-wide:1]", "[--a2ui-grid-wide:2]", "[--a2ui-grid-wide:3]", "[--a2ui-grid-wide:4]", "[--a2ui-grid-wide:5]", "[--a2ui-grid-wide:6]"];
const columnSpans = ["", "", "[--a2ui-col-span:2]", "[--a2ui-col-span:3]", "[--a2ui-col-span:4]", "[--a2ui-col-span:5]", "[--a2ui-col-span:6]"];
const rowSpans = ["", "", "row-span-2", "row-span-3", "row-span-4", "row-span-5", "row-span-6"];
const autoColumns = {
  small: "@min-[21.25rem]/a2ui-grid:[--a2ui-grid-wide:2] @min-[32.5rem]/a2ui-grid:[--a2ui-grid-wide:3] @min-[43.75rem]/a2ui-grid:[--a2ui-grid-wide:4] @min-[55rem]/a2ui-grid:[--a2ui-grid-wide:5] @min-[66.25rem]/a2ui-grid:[--a2ui-grid-wide:6]",
  medium: "@min-[25.25rem]/a2ui-grid:[--a2ui-grid-wide:2] @min-[38.5rem]/a2ui-grid:[--a2ui-grid-wide:3] @min-[51.75rem]/a2ui-grid:[--a2ui-grid-wide:4] @min-[65rem]/a2ui-grid:[--a2ui-grid-wide:5] @min-[78.25rem]/a2ui-grid:[--a2ui-grid-wide:6]",
  large: "@min-[33.25rem]/a2ui-grid:[--a2ui-grid-wide:2] @min-[50.5rem]/a2ui-grid:[--a2ui-grid-wide:3] @min-[67.75rem]/a2ui-grid:[--a2ui-grid-wide:4] @min-[85rem]/a2ui-grid:[--a2ui-grid-wide:5] @min-[102.25rem]/a2ui-grid:[--a2ui-grid-wide:6]",
};
const textStyles = {
  h1: "text-xl font-semibold", h2: "text-lg font-semibold", h3: "text-base font-semibold",
  h4: "text-sm font-semibold", h5: "text-sm font-medium", body: "text-sm", caption: "text-xs text-muted-foreground",
};
const icons = {
  info: IconInfoCircle, star: IconStar, calendar: IconCalendar, chart: IconChartBar, map: IconMap, clock: IconClock,
  check: IconCheck, warning: IconAlertTriangle, error: IconX, user: IconUser, users: IconUsers, mail: IconMail,
  phone: IconPhone, home: IconHome, search: IconSearch, settings: IconSettings, money: IconCurrencyDollar,
  cart: IconShoppingCart, package: IconPackage, truck: IconTruck, file: IconFile, folder: IconFolder,
  link: IconLink, lock: IconLock, bell: IconBell, heart: IconHeart,
};
const alertTones = {
  info: { Icon: IconInfoCircle, label: "Information", color: "border-border bg-muted/40" },
  success: { Icon: IconCheck, label: "Success", color: "border-green-600/45 bg-green-500/10" },
  warning: { Icon: IconAlertTriangle, label: "Warning", color: "border-amber-600/45 bg-amber-500/10" },
  error: { Icon: IconX, label: "Error", color: "border-destructive/50 bg-destructive/10" },
};
const stepLabels = { done: "Done", current: "Current", todo: "To do" };

type CatalogProps<Component = A2uiRenderComponent> = Omit<A2uiRenderNode, "component"> & { component: Component };
type CatalogRenderers = {
  [Name in A2uiRenderComponent["component"]]: ComponentType<CatalogProps<Extract<A2uiRenderComponent, { component: Name }>>>;
};

function CustomView({ component, valuePath }: CatalogProps<Extract<A2uiRenderComponent, { component: "Custom" }>>) {
  const block = useRef<HTMLDivElement>(null);
  const near = useNearViewport(block);
  // Like a page, a recently seen block stays loaded when a new question scrolls it away.
  const id = useId();
  const recent = useRecentPage(id, near);
  const value = useA2uiCustomValue(valuePath, component.value);
  return <div ref={block} className="min-w-0 overflow-hidden rounded-md border border-border bg-background text-foreground">
    <HtmlFrame title={component.title} html={component.html} visible={near || recent} initialHeight={component.height}
      fallback={component.title} custom={{ data: component.data, ...value }} />
  </div>;
}

function mapChildren<Value>(children: A2uiRenderNode[], render: (child: A2uiRenderNode, key: string, index: number) => Value) {
  const counts = new Map<string, number>();
  return children.map((child, index) => {
    const id = child.component.id;
    const occurrence = counts.get(id) ?? 0;
    counts.set(id, occurrence + 1);
    return render(child, `${id}:${occurrence}`, index);
  });
}

function renderChildren(children: A2uiRenderNode[]) {
  return mapChildren(children, (child, key) => <A2uiNodeView key={key} {...child} />);
}

function glyph(name: keyof typeof icons) {
  const Glyph = icons[name];
  return <Glyph aria-hidden="true" className="size-[1em] shrink-0" />;
}

function useVisualImage() {
  const { resolutions } = useContext(MediaContext);
  return (image: Parameters<typeof a2uiMediaSource>[2]) => {
    const { artifactId } = a2uiMediaSource(resolutions, "image", image);
    return artifactId ? artifactContentUrl(artifactId, true) : undefined;
  };
}

function SurfaceOverlay({ component, children }: CatalogProps<Extract<A2uiRenderComponent, { component: "Modal" | "Popover" }>>) {
  const primary = useContext(PrimaryContext);
  const trigger = children[0];
  const content = children[1];
  if (!trigger || !content) return null;
  const display = trigger.component.component === "Button" ? trigger.children[0]?.component : trigger.component;
  const label = display?.component === "Text" ? display.text : component.component === "Modal" ? "Open dialog" : "Open popover";
  const complexTrigger = display?.component !== "Text" && display?.component !== "Icon";
  return <Overlay kind={component.component} label={label} theme={primaryStyle(primary)}
    complexTrigger={complexTrigger}
    trigger={display?.component === "Icon" ? glyph(display.name) : complexTrigger ? <A2uiNodeView {...trigger} /> : label}>
    <A2uiNodeView {...content} />
  </Overlay>;
}

function SurfaceTabs({ component: { tabs }, children }: CatalogProps<Extract<A2uiRenderComponent, { component: "Tabs" }>>) {
  const entries = mapChildren(children, (child, key, index) => ({ child, key, title: tabs[index]!.title }));
  const [selected, setSelected] = useState(entries[0]!.key);
  const active = entries.some(({ key }) => key === selected) ? selected : entries[0]!.key;
  if (active !== selected) setSelected(active);
  return <Tabs.Root className="min-w-0" value={active} onValueChange={(value) => { if (typeof value === "string") setSelected(value); }}>
    <Tabs.List aria-label="Visual sections" className="flex min-w-0 gap-1 overflow-x-auto border-b border-border">
      {entries.map(({ key, title }) => <Tabs.Tab key={key} value={key}
        className="shrink-0 rounded-t-md px-3 py-2 text-sm text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring data-active:bg-muted data-active:text-foreground">
        {title}
      </Tabs.Tab>)}
    </Tabs.List>
    {entries.map(({ child, key }) => <Tabs.Panel key={key} value={key} className="min-w-0 pt-3 focus-visible:outline-2 focus-visible:outline-ring">
      <A2uiNodeView {...child} />
    </Tabs.Panel>)}
  </Tabs.Root>;
}

export const a2uiRenderers: CatalogRenderers = {
  Column: ({ component: { align = "stretch", justify = "start", gap = "medium", wrap, padding = "none" }, children }) =>
    <div className={`flex min-w-0 flex-col ${alignments[align]} ${justifications[justify]} ${gaps[gap]} ${paddings[padding]} ${wrap ? "flex-wrap" : ""}`}>
      {renderChildren(children)}
    </div>,
  Row: ({ component: { align = "stretch", justify = "start", gap = "medium", wrap = true }, children }) => {
    const weighted = children.some((child) => child.component.weight !== undefined);
    return <div className="@container/a2ui-row w-full min-w-0">
      <div className={`flex min-w-0 @max-[26rem]/a2ui-row:flex-col ${alignments[align]} ${justifications[justify]} ${gaps[gap]} ${wrap ? "flex-wrap" : ""}`}>
        {mapChildren(children, (child, key) => <div key={key}
          className={`min-w-0 @max-[26rem]/a2ui-row:max-w-full @max-[26rem]/a2ui-row:flex-none ${weighted ? weights[child.component.weight ?? 1] : "flex-[1_1_12rem]"} ${weighted && wrap ? "@min-[26rem]/a2ui-row:min-w-36" : ""}`}>
          <A2uiNodeView {...child} />
        </div>)}
      </div>
    </div>;
  },
  Card: ({ component: { padding = "medium", background }, children }) =>
    <div style={{ backgroundColor: background }} className={`min-w-0 rounded-lg border border-border bg-card text-card-foreground ${paddings[padding]}`}>{renderChildren(children)}</div>,
  Grid: ({ component: { columns, columnsNarrow, minItemWidth = "medium", gap = "medium" }, children }) =>
    <div className="@container/a2ui-grid w-full min-w-0">
      <div className={`a2ui-grid grid min-w-0 ${gaps[gap]} ${columns === "auto" ? autoColumns[minItemWidth] : gridColumns[columns]} ${columnsNarrow === 2 ? "[--a2ui-grid-narrow:2]" : ""}`}>
        {mapChildren(children, (child, key) => <div key={key}
          className={`a2ui-grid-item min-w-0 ${columnSpans[child.placement?.colSpan ?? 1]} ${rowSpans[child.placement?.rowSpan ?? 1]}`}>
          <A2uiNodeView {...child} />
        </div>)}
      </div>
    </div>,
  List: ({ component, children }) => {
    const pages = useVisualPages(children.length, component.pageSize);
    return <><ul role="list" className={`flex min-w-0 gap-2 ${component.direction === "horizontal" ? "flex-wrap" : "flex-col"}`}>
      {mapChildren(children, (child, key, index) => index >= pages.start && index < pages.end
        ? <li key={key} className="min-w-0"><A2uiNodeView {...child} /></li> : null)}
    </ul><PageControls pages={pages} /></>;
  },
  Text: ({ component: { variant = "body", text, color }, valuePath }) => {
    const display = useA2uiBoundText(valuePath, text);
    const Tag = variant === "body" || variant === "caption" ? "p" : variant;
    return <Tag className={`whitespace-pre-wrap wrap-anywhere ${textStyles[variant]}`}
      style={{ color: color ?? (Tag !== "p" ? "var(--a2ui-primary, inherit)" : undefined) }}>{display}</Tag>;
  },
  Divider: ({ component }) => component.axis === "vertical"
    ? <div role="separator" aria-orientation="vertical" className="min-h-4 w-px shrink-0 self-stretch bg-border" />
    : <hr className="w-full border-border" />,
  Image: ({ component: { alt, artifactId, url } }) => artifactId
    ? <Media image={{ alt, artifactId }} fill /> : url ? <Media image={{ alt, url }} fill /> : null,
  Video: ({ component }) => <PlaybackMedia kind="video" media={component} />,
  Model3D: ({ component }) => <Model3DBlock component={component} />,
  AudioPlayer: ({ component }) => <PlaybackMedia kind="audio" media={component} description={component.description} />,
  Icon: ({ component }) => {
    const Icon = icons[component.name];
    return <Icon aria-hidden="true" className="size-5 shrink-0 text-muted-foreground" style={{ color: component.color }} />;
  },
  Tabs: SurfaceTabs,
  Link: ({ component }) => <SurfaceLink {...component} color={component.color ?? "var(--a2ui-primary, inherit)"} className="inline-block rounded-md border border-border px-3 py-1.5 text-sm wrap-anywhere hover:bg-muted" />,
  Table: ({ component: { data, pageSize } }) => <TitledBlock title={data.title}><ComparisonView data={data} pageSize={pageSize} /></TitledBlock>,
  Chart: ({ component: { data } }) => <TitledBlock title={data.title}><ChartView data={data} /></TitledBlock>,
  Stats: ({ component: { data } }) => <TitledBlock title={data.title}><StatsView data={data} /></TitledBlock>,
  Progress: ({ component: { label, value, color } }) => <label className="block space-y-1 text-sm">
    <span className="block wrap-anywhere">{label} <span className="text-muted-foreground">{value}%</span></span>
    <progress value={value} max={100} style={{ accentColor: color ?? a2uiAccent }} className="block h-2 w-full accent-primary" />
  </label>,
  Badge: ({ component }) => <span style={{ color: component.color, borderColor: component.color }}
    className="inline-block rounded-full border border-border bg-muted px-2 py-0.5 text-xs wrap-anywhere">{component.label}</span>,
  Itinerary: ({ component: { data } }) => <TitledBlock title={data.title}><ItineraryView data={data} /></TitledBlock>,
  Flow: ({ component: { data } }) => <TitledBlock title={data.title}><FlowView data={data} /></TitledBlock>,
  ImageGallery: ({ component: { data } }) => <ImageGallery data={data} />,
  Alert: ({ component }) => {
    const { Icon, label, color } = alertTones[component.tone];
    return <div className={`flex min-w-0 gap-2 rounded-lg border p-3 text-sm ${color}`}>
      <Icon aria-hidden="true" className="size-5 shrink-0" />
      <div className="min-w-0 wrap-anywhere">
        <span className="sr-only">{label}: </span>{component.title && <p className="font-semibold">{component.title}</p>}
        <p className="whitespace-pre-wrap">{component.text}</p>
      </div>
    </div>;
  },
  Steps: ({ component: { items } }) => <ol role="list" className="space-y-2">
    {items.map(({ label, time, detail, status }, index) => <li key={index} aria-current={status === "current" ? "step" : undefined}
      className="flex gap-2 text-sm wrap-anywhere">
      <span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-xs">
        {status === "done" ? <IconCheck className="size-4" /> : index + 1}
      </span>
      <div className="min-w-0">
        <p className="font-medium">{label} <span className="text-xs font-normal text-muted-foreground">{stepLabels[status]}</span></p>
        {time && <p className="text-muted-foreground">{time}</p>}
        {detail && <p className="whitespace-pre-wrap">{detail}</p>}
      </div>
    </li>)}
  </ol>,
  Collapsible: ({ component, children }) => {
    const [choice, setChoice] = useState<boolean>();
    const open = choice ?? component.open ?? false;
    return <details open={open} onToggle={({ currentTarget }) => { if (currentTarget.open !== open) setChoice(currentTarget.open); }}
      className="min-w-0 rounded-lg border border-border p-3">
      <summary className="cursor-pointer text-sm font-medium wrap-anywhere focus-visible:outline-2 focus-visible:outline-ring">{component.title}</summary>
      <div className="mt-2 min-w-0">{renderChildren(children)}</div>
    </details>;
  },
  Code: ({ component }) => <ChatCodeBlock text={component.text} language={component.language} />,
  Custom: CustomView,
  FollowUpChips: ({ component: { items } }) => {
    const reply = useContext(PageReplyContext);
    return <div role="group" aria-label="Suggested replies" className="flex flex-wrap gap-2">
      {items.map(({ label, reply: draft }, index) => <Button key={index} type="button" size="sm" variant="outline"
        className="h-auto min-h-9 max-w-full rounded-full py-1.5 whitespace-normal wrap-anywhere" disabled={!reply} onClick={() => reply?.current?.(draft)}>{label}</Button>)}
    </div>;
  },
  Toggle: ({ component, valuePath }) => <Toggle component={component} path={valuePath} icon={glyph} />,
  SegmentedControl: ({ component, valuePath }) => <Segmented component={component} path={valuePath} icon={glyph} />,
  Rating: ({ component, valuePath }) => <Rating component={component} path={valuePath} />,
  RadioCards: ({ component, valuePath }) => {
    const image = useVisualImage();
    return <RadioCards component={component} path={valuePath} icon={glyph} image={image} />;
  },
  ColorPicker: ({ component, valuePath }) => <ColorPicker component={component} path={valuePath} />,
  Modal: SurfaceOverlay,
  Popover: SurfaceOverlay,
  Tooltip: ({ component, children }) => <Tooltip component={component}>{renderChildren(children)}</Tooltip>,
  Accordion: ({ component, children }) => <Accordion component={component}>{renderChildren(children)}</Accordion>,
  Carousel: ({ component, children }) => {
    const pages = useVisualPages(children.length, component.itemsPerView);
    return <div role="region" aria-label="Carousel">
      <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${component.itemsPerView}, minmax(0, 1fr))` }}>
        {mapChildren(children, (child, key, index) => index >= pages.start && index < pages.end ? <A2uiNodeView key={key} {...child} /> : null)}
      </div><PageControls pages={pages} dots={component.showDots} color={component.color} />
    </div>;
  },
  Avatar: ({ component }) => {
    const image = useVisualImage();
    return <Avatar avatar={component} src={image(component)} />;
  },
  AvatarGroup: ({ component }) => {
    const image = useVisualImage();
    const extra = component.items.length - component.max;
    return <div role="group" aria-label="People" className="flex flex-wrap items-center gap-1.5">
      {component.items.slice(0, component.max).map((item, index) => <Avatar key={index} avatar={item} src={image(item)} groupColor={component.color} />)}
      {extra > 0 && <span aria-label={`${extra} more people`} className="rounded-full bg-muted px-2 py-1 text-sm" style={{ color: component.color }}>+{extra}</span>}
    </div>;
  },
  Timeline: ({ component }) => <ol className={`flex gap-3 ${component.orientation === "horizontal" ? "overflow-x-auto pb-2" : "flex-col"}`}>
    {component.items.map(({ title, time, text, icon, color }, index) => <li key={index}
      className={`flex gap-2 border-l-2 pl-2 text-sm ${component.orientation === "horizontal" ? "min-w-36" : ""}`}
      style={{ borderColor: color ?? component.color ?? a2uiAccent }}>
      {icon && <span className="pt-1" style={{ color: color ?? component.color ?? a2uiAccent }}>{glyph(icon)}</span>}
      <div className="min-w-0 wrap-anywhere"><p className="font-semibold">{title}</p>
        {time && <p className="text-muted-foreground">{time}</p>}{text && <p className="whitespace-pre-wrap">{text}</p>}
      </div>
    </li>)}
  </ol>,
  ProgressRing: ({ component }) => <ProgressRing component={component} />,
  Countdown: ({ component }) => <Countdown component={component} />,
  Quote: ({ component }) => <figure className="border-l-2 pl-3 text-sm" style={{ borderColor: component.color ?? a2uiAccent }}>
    <blockquote className="whitespace-pre-wrap wrap-anywhere">{component.text}</blockquote>
    {(component.author || component.source) && <figcaption className="text-muted-foreground">
      {component.author}{component.author && component.source ? " · " : ""}
      {component.source && <SurfaceLink {...component.source} className="underline" />}
    </figcaption>}
  </figure>,
  Callout: ({ component }) => <aside className="flex min-w-0 gap-2 rounded-lg border border-s-4 bg-muted/40 p-3 text-sm"
    style={{ borderInlineStartColor: component.color ?? a2uiAccent }}>
    {component.icon && <span className="pt-1" style={{ color: component.color ?? a2uiAccent }}>{glyph(component.icon)}</span>}
    <div className="min-w-0 wrap-anywhere">{component.title && <p className="font-semibold">{component.title}</p>}
      <p className="whitespace-pre-wrap">{component.text}</p></div>
  </aside>,
  TagGroup: ({ component }) => <ul aria-label="Tags" className="flex flex-wrap gap-1.5">
    {component.tags.map(({ label, color }, index) => <li key={index} className="rounded-full border bg-muted px-2 py-0.5 text-xs wrap-anywhere"
      style={{ color: color ?? component.color, borderColor: color ?? component.color }}>{label}</li>)}
  </ul>,
  Breadcrumb: ({ component }) => <Navigation component={component} icon={glyph} />,
  Menu: ({ component }) => <Navigation component={component} icon={glyph} />,
  ...a2uiFormRenderers,
};

function TitledBlock({ title, children }: { title: string; children: ReactNode }) {
  return <div className="min-w-0 space-y-2"><h3 style={{ color: "var(--a2ui-primary, inherit)" }} className="text-sm font-semibold wrap-anywhere">{title}</h3>{children}</div>;
}

function PlaybackMedia({ kind, media, description }: {
  kind: "video" | "audio"; media: { url?: string | undefined; artifactId?: string | undefined }; description?: string | undefined;
}) {
  const { resolutions } = useContext(MediaContext);
  const { artifactId, source } = a2uiMediaSource(resolutions, kind, media);
  const embed = kind === "video" && !artifactId && media.url ? videoEmbedUrl(media.url) : undefined;
  if (embed) return <iframe src={embed} title="Video" loading="lazy" referrerPolicy="strict-origin-when-cross-origin" allowFullScreen
    allow="encrypted-media; fullscreen; picture-in-picture" sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
    className="aspect-video w-full max-w-2xl rounded-md border-0 bg-black" />;
  const title = kind === "video" ? "Video" : "Audio";
  return <div className="min-w-0 space-y-1">
    {artifactId ? <ArtifactPlayback key={artifactId} kind={kind} id={artifactId} title={title} description={description} />
      : <MediaPlaceholder title={title} alt={description} />}
    {source && <SurfaceLink {...source} className="block text-sm underline" />}
  </div>;
}

function ArtifactPlayback({ kind, id, title, description }: {
  kind: "video" | "audio"; id: string; title: string; description?: string | undefined;
}) {
  const [broken, setBroken] = useState(false);
  if (broken) return <MediaPlaceholder title={title} alt={description} />;
  const Tag = kind;
  return <>
    {description && <p className="wrap-anywhere text-sm">{description}</p>}
    <Tag src={artifactContentUrl(id, true)} controls preload="none" crossOrigin="anonymous" onError={() => setBroken(true)}
      aria-label={description ?? title} className={kind === "video" ? "aspect-video max-h-80 w-full rounded-md object-contain" : "w-full max-w-full"} />
  </>;
}

const Model3DViewer = lazy(() => import("./model3d-viewer"));
const modelHeights = { small: 192, medium: 288, large: 416 } as const;

function Model3DBlock({ component }: { component: Extract<A2uiRenderComponent, { component: "Model3D" }> }) {
  const { resolutions } = useContext(MediaContext);
  const { artifactId, source } = a2uiMediaSource(resolutions, "model", component);
  const [state, setState] = useState<{ id: string; data?: ArrayBuffer; failed?: true }>();
  useEffect(() => {
    if (!artifactId) return;
    const controller = new AbortController();
    setState({ id: artifactId });
    loadModelArtifact(artifactId, controller.signal).then(
      (data) => setState(data ? { id: artifactId, data } : { id: artifactId, failed: true }),
      () => { if (!controller.signal.aborted) setState({ id: artifactId, failed: true }); },
    );
    return () => controller.abort();
  }, [artifactId]);
  const alt = component.alt || "3D model";
  const current = state?.id === artifactId ? state : undefined;
  const height = modelHeights[component.height ?? "medium"];
  return <div className="min-w-0 space-y-1">
    {current?.data && !current.failed
      ? <Suspense fallback={<div role="status" aria-label="Loading 3D model" className="w-full animate-pulse rounded-md bg-muted" style={{ height }} />}>
        <Model3DViewer data={current.data} alt={alt} autoRotate={component.autoRotate ?? false} cameraControls={component.cameraControls ?? true}
          background={component.background} height={height} onError={() => setState({ id: current.id, failed: true })} />
      </Suspense>
      : artifactId && !current?.failed
        ? <div role="status" aria-label="Loading 3D model" className="w-full animate-pulse rounded-md bg-muted" style={{ height }} />
        : <MediaPlaceholder title="3D model" alt={alt} />}
    {source && <SurfaceLink {...source} className="block text-sm underline" />}
  </div>;
}

function A2uiNodeView(node: A2uiRenderNode) {
  // The catalog type pairs each renderer with the props for its discriminant.
  const Renderer = a2uiRenderers[node.component.component] as ComponentType<CatalogProps>;
  return <Renderer {...node} />;
}

export default function SurfaceContent({ surface, threadId, viewer, submitAction, fallbackTitle }: {
  surface: A2uiSurface | A2uiPreviewSurface; fallbackTitle?: string | undefined; threadId?: string | undefined; viewer?: string | undefined; submitAction?: SubmitSurfaceAction | undefined;
}) {
  const media = "anchorMessageId" in surface ? { preview: false, resolutions: surface.resolvedMedia } : { preview: true };
  return <MediaContext.Provider value={media}>
    <SurfaceBody surface={surface} threadId={threadId} viewer={viewer} submitAction={submitAction} fallbackTitle={fallbackTitle} />
  </MediaContext.Provider>;
}

function SurfaceBody({ surface, threadId, viewer, submitAction, fallbackTitle }: Parameters<typeof SurfaceContent>[0]) {
  const input = "anchorMessageId" in surface ? readA2uiSurfaceInput(surface) : readA2uiPreviewInput(surface);
  const root = input && "components" in input ? resolveA2uiComposition(input) : null;
  const title = (input && a2uiDisplayTitle(input, root)) || fallbackTitle;
  const fallback = <VisualFallback title={title} summary={surface.summary} />;
  if (!input) return fallback;
  const primary = input.theme?.primaryColor;
  if ("components" in input) {
    return root ? <ToolRenderBoundary name="Visual" resetKey={surface} fallback={fallback}>
      <PrimaryContext.Provider value={primary}>
        <div className="contents" style={primaryStyle(primary)}>
          <SurfaceComposition key={surface.surfaceId} input={input} root={root} revision={surface.revision} preview={!("anchorMessageId" in surface)}
            threadId={threadId} viewer={viewer} surfaceId={surface.surfaceId} submitAction={"anchorMessageId" in surface ? submitAction : undefined}>
            {(rendered) => <A2uiNodeView key={rendered.component.id} {...rendered} />}
          </SurfaceComposition>
        </div>
      </PrimaryContext.Provider>
    </ToolRenderBoundary> : fallback;
  }
  const { state, warnings } = applyA2uiOperations(new Map(), surface.a2ui_operations);
  const current = state.get(surface.surfaceId);
  if (!current || warnings.length) return fallback;
  const converted = convertSurfaceToUISpec(current, { keepUnknownComponents: true });
  const component = a2uiCatalog[input.template].component;
  const spec = converted.spec as { $type?: unknown } | null;
  if (converted.warnings.length || spec?.$type !== component) return fallback;
  return <div className="contents" style={primaryStyle(primary)}><h3 style={{ color: primary }} className="break-words text-sm font-semibold">{input.data.title}</h3>
    {input.template === "comparison" ? <ComparisonView data={input.data} />
      : input.template === "chart" ? <ChartView data={input.data} />
        : input.template === "stats" ? <StatsView data={input.data} />
          : input.template === "flow" ? <FlowView data={input.data} /> : <ItineraryView data={input.data} />}
  </div>;
}

