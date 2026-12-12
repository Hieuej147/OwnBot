import { lazy, Suspense, useState, type ComponentType, type ReactNode } from "react";
import { Tabs } from "@base-ui/react/tabs";
import { IconCalendar, IconChartBar, IconClock, IconInfoCircle, IconMap, IconStar } from "@tabler/icons-react";
import { applyA2uiOperations, convertSurfaceToUISpec } from "@assistant-ui/generative-ui/a2ui";
import {
  a2uiCatalog, readA2uiPreviewInput, readA2uiSurfaceInput, resolveA2uiComposition,
  type A2uiImage, type A2uiPreviewSurface, type A2uiRenderComponent, type A2uiRenderNode, type A2uiSurface,
} from "@ownbot/contracts";
import { artifactContentUrl } from "../../lib/chat/artifacts";
import { a2uiFormRenderers, SurfaceComposition, useA2uiBoundText, type SubmitSurfaceAction } from "./a2ui-form";
import DataTable from "./a2ui-table";

const ChartPlot = lazy(() => import("./a2ui-chart"));

type Comparison = ReturnType<typeof a2uiCatalog.comparison.data.parse>;
type Chart = ReturnType<typeof a2uiCatalog.chart.data.parse>;
type Stats = ReturnType<typeof a2uiCatalog.stats.data.parse>;
type Itinerary = ReturnType<typeof a2uiCatalog.itinerary.data.parse>;

function SurfaceImage({ image, src }: { image: A2uiImage; src: string }) {
  const [broken, setBroken] = useState(false);
  return broken ? <span className="block text-sm font-normal text-muted-foreground">{image.alt}</span>
    : <img src={src} alt={image.alt} loading="lazy" referrerPolicy="no-referrer"
        onError={() => setBroken(true)} className="mt-1 max-h-48 max-w-full rounded-md object-contain" />;
}

function Media({ image, link }: { image?: A2uiImage | undefined; link?: { label: string; url: string } | undefined }) {
  const src = image ? "artifactId" in image ? artifactContentUrl(image.artifactId, true) : image.url : undefined;
  return <>
    {image && src && <SurfaceImage key={src} image={image} src={src} />}
    {link && <SurfaceLink {...link} className="mt-1 block break-words text-sm font-normal underline underline-offset-2" />}
  </>;
}

function SurfaceLink({ label, url, className }: { label: string; url: string; className: string }) {
  return <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"
    className={`${className} focus-visible:outline-2 focus-visible:outline-ring`}>
    {label} <span className="text-muted-foreground">({new URL(url).hostname})</span>
  </a>;
}

function ComparisonView({ data }: { data: Comparison }) {
  return <DataTable title={data.title} columns={["Option", ...data.columns]} count={data.items.length} renderRow={(index) => {
    const item = data.items[index]!;
    return <tr key={index} data-row={index} aria-rowindex={index + 2}>
      <th scope="row" className="border-t border-border px-3 py-2 align-top font-medium wrap-anywhere">{item.label}<Media {...item} /></th>
      {item.values.map((value, column) => <td key={column} className="border-t border-border whitespace-pre-wrap px-3 py-2 align-top wrap-anywhere">{value}</td>)}
    </tr>;
  }} />;
}

function ChartView({ data }: { data: Chart }) {
  const unit = data.kind !== "scatter" && data.unit ? ` (${data.unit})` : "";
  const { columns, rows } = data.kind === "scatter"
    ? { columns: ["Series", data.xLabel ?? "X", data.yLabel ?? "Y"], rows: data.series.flatMap(({ label, points }) => points.map(({ x, y }) => ({ label, values: [x, y] }))) }
    : data.kind === "pie"
    ? { columns: ["Category", `Value${unit}`], rows: data.slices.map(({ label, value }) => ({ label, values: [value] })) }
    : { columns: ["Category", ...data.series.map((label) => `${label}${unit}`)], rows: data.points };
  return <>
    {rows.length > 0 && <Suspense fallback={null}><ChartPlot chart={data} /></Suspense>}
    <details>
      <summary className="cursor-pointer text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">Data</summary>
      <DataTable title={data.title} columns={columns} count={rows.length} renderRow={(index) => <tr key={index} data-row={index} aria-rowindex={index + 2}>
        <th scope="row" className="border-t border-border px-3 py-2 font-medium wrap-anywhere">{rows[index]!.label}</th>
        {rows[index]!.values.map((value, column) => <td key={column} className="border-t border-border px-3 py-2 tabular-nums wrap-anywhere">{value}</td>)}
      </tr>} />
    </details>
  </>;
}

function StatsView({ data }: { data: Stats }) {
  return <>
    <Media {...data} />
    <dl className="grid grid-cols-1 gap-2 min-[420px]:grid-cols-2">
      {data.items.map(({ label, value, detail }, index) => <div key={index} className="min-w-0 rounded-lg border border-border bg-muted/40 p-3">
        <dt className="break-words text-sm text-muted-foreground">{label}</dt>
        <dd className="break-words text-xl font-semibold tabular-nums">{value}</dd>
        {detail && <dd className="mt-1 whitespace-pre-wrap break-words text-sm text-muted-foreground">{detail}</dd>}
      </div>)}
    </dl>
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
const textStyles = {
  h1: "text-xl font-semibold", h2: "text-lg font-semibold", h3: "text-base font-semibold",
  h4: "text-sm font-semibold", h5: "text-sm font-medium", body: "text-sm", caption: "text-xs text-muted-foreground",
};
const icons = { info: IconInfoCircle, star: IconStar, calendar: IconCalendar, chart: IconChartBar, map: IconMap, clock: IconClock };

type CatalogProps<Component = A2uiRenderComponent> = Omit<A2uiRenderNode, "component"> & { component: Component };
type CatalogRenderers = {
  [Name in A2uiRenderComponent["component"]]: ComponentType<CatalogProps<Extract<A2uiRenderComponent, { component: Name }>>>;
};

function Layout({ row, align = "stretch", justify = "start", children }: {
  row?: boolean; align?: keyof typeof alignments | undefined; justify?: keyof typeof justifications | undefined; children: ReactNode;
}) {
  return <div className={`flex min-w-0 gap-3 ${row ? "flex-wrap" : "flex-col"} ${alignments[align]} ${justifications[justify]}`}>{children}</div>;
}

function renderChildren(children: A2uiRenderNode[]) {
  return children.map((child, index) => <A2uiNodeView key={`${child.component.id}-${index}`} {...child} />);
}

export const a2uiRenderers: CatalogRenderers = {
  Column: ({ component, children }) => <Layout align={component.align} justify={component.justify}>{renderChildren(children)}</Layout>,
  Row: ({ component, children }) => <Layout row align={component.align} justify={component.justify}>{children.map((child, index) =>
    <div key={`${child.component.id}-${index}`} className="min-w-0 flex-[1_1_12rem]"><A2uiNodeView {...child} /></div>)}</Layout>,
  Card: ({ children }) => <div className="min-w-0 rounded-lg border border-border bg-card p-3 text-card-foreground">{renderChildren(children)}</div>,
  List: ({ component, children }) => <ul role="list" className={`flex min-w-0 gap-2 ${component.direction === "horizontal" ? "flex-wrap" : "flex-col"}`}>
    {children.map((child, index) => <li key={`${child.component.id}-${index}`} className="min-w-0"><A2uiNodeView {...child} /></li>)}
  </ul>,
  Text: ({ component: { variant = "body", text }, valuePath }) => {
    const display = useA2uiBoundText(valuePath, text);
    const Tag = variant === "body" || variant === "caption" ? "p" : variant;
    return <Tag className={`whitespace-pre-wrap wrap-anywhere ${textStyles[variant]}`}>{display}</Tag>;
  },
  Divider: ({ component }) => component.axis === "vertical"
    ? <div role="separator" aria-orientation="vertical" className="min-h-4 w-px shrink-0 self-stretch bg-border" />
    : <hr className="w-full border-border" />,
  Image: ({ component: { alt, artifactId, url } }) => artifactId
    ? <Media image={{ alt, artifactId }} /> : url ? <Media image={{ alt, url }} /> : null,
  Video: ({ component: { url, artifactId } }) => <video src={artifactId ? artifactContentUrl(artifactId, true) : url} controls preload="none" crossOrigin="anonymous"
    aria-label="Video" className="aspect-video max-h-80 w-full rounded-md object-contain" />,
  AudioPlayer: ({ component: { url, artifactId, description } }) => <div className="min-w-0 space-y-1">
    {description && <p className="wrap-anywhere text-sm">{description}</p>}
    <audio src={artifactId ? artifactContentUrl(artifactId, true) : url} controls preload="none" crossOrigin="anonymous"
      aria-label={description ?? "Audio"} className="w-full max-w-full" />
  </div>,
  Icon: ({ component }) => {
    const Icon = icons[component.name];
    return <Icon aria-hidden="true" className="size-5 shrink-0 text-muted-foreground" />;
  },
  Tabs: ({ component: { tabs }, children }) => <Tabs.Root className="min-w-0" defaultValue={0}>
    <Tabs.List aria-label="Visual sections" className="flex min-w-0 gap-1 overflow-x-auto border-b border-border">
      {tabs.map(({ title }, index) => <Tabs.Tab key={index} value={index}
        className="shrink-0 rounded-t-md px-3 py-2 text-sm text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring data-active:bg-muted data-active:text-foreground">
        {title}
      </Tabs.Tab>)}
    </Tabs.List>
    {children.map((child, index) => <Tabs.Panel key={index} value={index} className="min-w-0 pt-3 focus-visible:outline-2 focus-visible:outline-ring">
      <A2uiNodeView {...child} />
    </Tabs.Panel>)}
  </Tabs.Root>,
  Link: ({ component }) => <SurfaceLink {...component} className="inline-block rounded-md border border-border px-3 py-1.5 text-sm wrap-anywhere hover:bg-muted" />,
  Table: ({ component: { data } }) => <TitledBlock title={data.title}><ComparisonView data={data} /></TitledBlock>,
  Chart: ({ component: { data } }) => <TitledBlock title={data.title}><ChartView data={data} /></TitledBlock>,
  Stats: ({ component: { data } }) => <TitledBlock title={data.title}><StatsView data={data} /></TitledBlock>,
  Progress: ({ component: { label, value } }) => <label className="block space-y-1 text-sm">
    <span className="block wrap-anywhere">{label} <span className="text-muted-foreground">{value}%</span></span>
    <progress value={value} max={100} className="block h-2 w-full accent-primary" />
  </label>,
  Badge: ({ component }) => <span className="inline-block rounded-full border border-border bg-muted px-2 py-0.5 text-xs wrap-anywhere">{component.label}</span>,
  Itinerary: ({ component: { data } }) => <TitledBlock title={data.title}><ItineraryView data={data} /></TitledBlock>,
  ...a2uiFormRenderers,
};

function TitledBlock({ title, children }: { title: string; children: ReactNode }) {
  return <div className="min-w-0 space-y-2"><h3 className="text-sm font-semibold wrap-anywhere">{title}</h3>{children}</div>;
}

function A2uiNodeView(node: A2uiRenderNode) {
  // The catalog type pairs each renderer with the props for its discriminant.
  const Renderer = a2uiRenderers[node.component.component] as ComponentType<CatalogProps>;
  return <Renderer {...node} />;
}

export default function SurfaceContent({ surface, submitAction }: {
  surface: A2uiSurface | A2uiPreviewSurface; submitAction?: SubmitSurfaceAction | undefined;
}) {
  const fallback = <p className="whitespace-pre-wrap break-words text-sm">{surface.summary}</p>;
  const input = "anchorMessageId" in surface ? readA2uiSurfaceInput(surface) : readA2uiPreviewInput(surface);
  if (!input) return fallback;
  if ("components" in input) {
    const root = resolveA2uiComposition(input);
    return root ? <SurfaceComposition key={`${surface.surfaceId}:${surface.revision}`} input={input} revision={surface.revision}
      submitAction={"anchorMessageId" in surface ? submitAction : undefined}>
      <A2uiNodeView {...root} />
    </SurfaceComposition> : fallback;
  }
  const { state, warnings } = applyA2uiOperations(new Map(), surface.a2ui_operations);
  const current = state.get(surface.surfaceId);
  if (!current || warnings.length) return fallback;
  const converted = convertSurfaceToUISpec(current, { keepUnknownComponents: true });
  const component = a2uiCatalog[input.template].component;
  const spec = converted.spec as { $type?: unknown } | null;
  if (converted.warnings.length || spec?.$type !== component) return fallback;
  return <><h3 className="break-words text-sm font-semibold">{input.data.title}</h3>
    {input.template === "comparison" ? <ComparisonView data={input.data} />
      : input.template === "chart" ? <ChartView data={input.data} />
        : input.template === "stats" ? <StatsView data={input.data} /> : <ItineraryView data={input.data} />}
  </>;
}

