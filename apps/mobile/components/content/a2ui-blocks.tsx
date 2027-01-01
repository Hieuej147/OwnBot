import { ARTIFACT_INLINE_MAX_BYTES, a2uiMediaSource, comparisonColumns, isArtifactImage, type A2uiFlow, type A2uiImage,
  type A2uiImageGallery, type a2uiCatalog } from "@ownbot/contracts";
import { avatarInitials, avatarSizes, countdownText, layoutFlow, ringSizes, textOnHex, visualPage, watchCountdown } from "@ownbot/client-core";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { Image, Pressable, ScrollView, View, type ImageStyle } from "react-native";
import { Text } from "../shared/text";
import Svg, { Circle, Path } from "react-native-svg";
import { foregroundRequest } from "../../lib/api/host";
import { useTheme } from "../../lib/appearance/theme";
import { base64 } from "../../lib/content/base64";
import { useSession } from "../../lib/session/session";
import { Icon } from "../shared/icon";
import { Button } from "../shared/button";
import { ChartView, Trend } from "./a2ui-chart";
import { DataTable } from "./data-table";
import { useVisualMedia, useVisualScope } from "./visual-scope";
import { Disclosure, WebLink } from "./primitives";
import type { A2uiRenderComponent } from "@ownbot/contracts";

type Component<Name extends A2uiRenderComponent["component"]> = Extract<A2uiRenderComponent, { component: Name }>;

export function useVisualPages(length: number, pageSize?: number) {
  const [selected, select] = useState(0);
  return { ...visualPage(length, selected, pageSize), select };
}

export function Title({ title, color }: { title: string; color?: string | undefined }) {
  return <Text accessibilityRole="header" className="text-lg font-semibold text-foreground" style={{ color }}>{title}</Text>;
}

export function ArtifactImage({ id, alt, style, fallback }: { id: string; alt: string; style?: ImageStyle; fallback?: ReactNode }) {
  const { foreground, request } = useSession();
  const image = useQuery({
    queryKey: ["surface-image", id], enabled: !!foreground && !foreground.aborted,
    gcTime: 0, staleTime: Infinity, retry: false,
    async queryFn({ signal }) {
      if (!foreground) throw new Error("The app is in the background.");
      const response = await foregroundRequest(request, foreground)(`/api/artifacts/${encodeURIComponent(id)}/content?inline=1`, { signal });
      const mime = response.headers.get("content-type") ?? "";
      if (!response.ok || !isArtifactImage(mime) || Number(response.headers.get("content-length")) > ARTIFACT_INLINE_MAX_BYTES) {
        await response.body?.cancel();
        throw new Error("Image unavailable.");
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > ARTIFACT_INLINE_MAX_BYTES) throw new Error("Image unavailable.");
      return `data:${mime};base64,${base64(bytes)}`;
    },
  });
  return image.data
    ? <Image accessible={!!alt} accessibilityLabel={alt} source={{ uri: image.data }} resizeMode={style ? "cover" : "contain"}
      className={style ? undefined : "h-40 w-full"} style={style} />
    : fallback === undefined ? <MediaPlaceholder alt={alt} loading={!image.isError} /> : fallback;
}

export function MediaPlaceholder({ title, alt, loading }: { title?: string | undefined; alt?: string | undefined; loading?: boolean }) {
  const { preview } = useVisualMedia();
  return <View className="gap-1">
    {title && <Text className="text-muted-foreground">{title}</Text>}
    {alt && <Text className="text-muted-foreground">{alt}</Text>}
    {preview || loading ? <View accessible accessibilityLabel="Loading media" className="h-24 rounded-md bg-muted" />
      : <Text className="text-muted-foreground">Could not load this media</Text>}
  </View>;
}

export function Media({ image, link }: { image?: A2uiImage | undefined; link?: { label: string; url: string } | undefined }) {
  const { resolutions } = useVisualMedia();
  const { artifactId, source } = a2uiMediaSource(resolutions, "image", image ?? {});
  return <>
    {image && (artifactId ? <ArtifactImage id={artifactId} alt={image.alt} /> : <MediaPlaceholder alt={image.alt} />)}
    {source && source.url !== link?.url && <WebLink {...source} />}
    {link && <WebLink {...link} />}
  </>;
}

function FlowView({ data }: { data: A2uiFlow }) {
  const [availableWidth, setAvailableWidth] = useState<number>();
  const flow = layoutFlow(data, availableWidth);
  const theme = useTheme();
  const diagram = <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden
    style={{ width: flow.width, height: flow.height }}>
    <Svg width={flow.width} height={flow.height} style={{ position: "absolute" }}>
      {flow.edges.map((edge, index) => <Path key={index} d={edge.path} fill="none" stroke={theme.secondary} strokeWidth={1.5} />)}
    </Svg>
    {flow.nodes.map(({ id, x, y, label, kind, group }) => <View key={id}
      className="absolute justify-center overflow-hidden rounded-lg border border-border bg-card p-2"
      style={{ left: x, top: y, width: flow.nodeWidth, height: flow.nodeHeight }}>
      <Text numberOfLines={2} className="text-center font-medium text-foreground">{label}</Text>
      {(kind || group) && <Text numberOfLines={1} className="text-center text-xs text-muted-foreground">
        {[kind, group].filter(Boolean).join(" · ")}
      </Text>}
    </View>)}
    {flow.edges.map(({ pill }, index) => pill && <View key={index}
      className="absolute items-center justify-center rounded-full border border-border bg-background"
      style={{ left: pill.x, top: pill.y, width: pill.width, height: pill.height }}>
      <Text allowFontScaling={false} className="text-center text-foreground"
        style={{ fontSize: 12, includeFontPadding: false, lineHeight: 14 }}>{pill.text}</Text>
    </View>)}
  </View>;
  return <View className="gap-2">
    <View onLayout={({ nativeEvent }) => setAvailableWidth(nativeEvent.layout.width)}
      accessible accessibilityRole="image" accessibilityLabel={[
        data.title, ...flow.nodes.map(({ label, kind, group }) => [label, kind, group].filter(Boolean).join(", ")),
        ...flow.edges.map(({ from, to, label }) => `${from} to ${to}${label ? `, ${label}` : ""}`),
      ].join(". ")}>
      {availableWidth !== undefined && flow.width > availableWidth
        ? <ScrollView horizontal nestedScrollEnabled className="max-w-full">{diagram}</ScrollView>
        : diagram}
    </View>
    {flow.edges.map(({ label, legendNumber }, index) => legendNumber !== undefined
      && <Text key={index} className="text-foreground">{legendNumber}. {label}</Text>)}
    <Disclosure label="Diagram as text">
      {flow.nodes.map(({ id, label, kind, group }) => <Text key={id} className="text-foreground">
        {[label, kind, group].filter(Boolean).join(" · ")}
      </Text>)}
      {flow.edges.map((edge, index) => <Text key={index} className="text-foreground">
        {edge.from} → {edge.to}{edge.label ? ` (${edge.label})` : ""}
      </Text>)}
    </Disclosure>
  </View>;
}

export function ImageGallery({ data }: { data: A2uiImageGallery }) {
  const [selected, setSelected] = useState(0);
  const index = Math.min(selected, data.items.length - 1);
  const { caption, source, ...image } = data.items[index]!;
  return <View className="gap-2">
    <Title title={data.title} />
    <Media image={image} link={source} />
    <Text className="text-foreground">{caption}</Text>
    {data.items.length > 1 && <View className="flex-row flex-wrap items-center gap-2">
      <Button label="Previous image" secondary disabled={index === 0} onPress={() => setSelected(index - 1)} />
      <Text accessibilityLiveRegion="polite" className="text-muted-foreground">{index + 1} of {data.items.length}</Text>
      <Button label="Next image" secondary disabled={index === data.items.length - 1} onPress={() => setSelected(index + 1)} />
    </View>}
  </View>;
}

type Blocks = { [K in keyof typeof a2uiCatalog]: { template: K; data: ReturnType<(typeof a2uiCatalog)[K]["data"]["parse"]> } };
type Block = Blocks[keyof Blocks];
const trendArrows = { up: "arrowUp", down: "arrowDown", flat: "arrowRight" } as const;
const trendLabels = { up: "Increase", down: "Decrease", flat: "No change" };

export function CatalogBlock({ block, primary, pageSize }: { block: Block; primary?: string | undefined; pageSize?: number | undefined }) {
  const { template, data } = block;
  return <View className="gap-2">
    <Title title={data.title} color={primary} />
    {template === "comparison" ? <DataTable title={data.title} columns={comparisonColumns(data)} rows={data.items} pageSize={pageSize}
      renderDetail={(index) => <Media {...data.items[index]!} />} />
      : template === "chart" ? <ChartView chart={data} />
      : template === "flow" ? <FlowView data={data} />
      : template === "stats" ? <>
        <Media {...data} />
        {data.items.map(({ label, value, detail, change, trend }, index) => <View key={index}
          className="gap-1 rounded-lg border border-border bg-card p-3">
          <Text className="text-muted-foreground">{label}</Text>
          <Text className="text-xl font-semibold text-foreground">{value}</Text>
          {change && <View accessible accessibilityLabel={`${trendLabels[change.direction]}, ${change.tone}, ${change.value}`}
            className="flex-row items-center gap-1.5">
            <Icon name={trendArrows[change.direction]} size={16} className="text-muted-foreground" />
            <Text className={`shrink ${change.tone === "bad" ? "text-destructive" : "text-foreground"}`}>{change.value}</Text>
            <Icon name={change.tone === "good" ? "check" : change.tone === "bad" ? "close" : "minus"} size={15} className="text-muted-foreground" />
          </View>}
          {trend && <Trend values={trend} />}
          {detail && <Text className="text-muted-foreground">{detail}</Text>}
        </View>)}
      </> : <View className="gap-3 border-l border-border pl-3">
        {data.stops.map((stop, index) => <View key={index} className="gap-1">
          <Text className="text-muted-foreground">{stop.time}</Text>
          <Text className="font-semibold text-foreground">{stop.label}</Text>
          {stop.detail && <Text className="text-foreground">{stop.detail}</Text>}
          <Media {...stop} />
        </View>)}
      </View>}
  </View>;
}

export function PageControls({ pages, dots, color }: { pages: ReturnType<typeof useVisualPages>; dots?: boolean | undefined; color?: string | undefined }) {
  const { page, total, select } = pages;
  const theme = useTheme();
  const { primary } = useVisualScope();
  if (total < 2) return null;
  return <View className="flex-row flex-wrap items-center gap-2">
    <Button label="Previous" secondary disabled={page === 0} onPress={() => select(page - 1)} />
    <Text accessibilityLiveRegion="polite" className="text-foreground">{page + 1} / {total}</Text>
    <Button label="Next" secondary disabled={page === total - 1} onPress={() => select(page + 1)} />
    {dots && Array.from({ length: total }, (_, index) => <Pressable key={index}
      accessibilityRole="button" accessibilityLabel={`Go to page ${index + 1}`} accessibilityState={{ selected: index === page }}
      className="min-h-8 min-w-8 items-center justify-center" onPress={() => select(index)}>
      <View className="size-2 rounded-full" style={{ backgroundColor: index === page ? color ?? primary ?? theme.primary : theme.secondary }} />
    </Pressable>)}
  </View>;
}

const statusColors = { online: "#16a34a", away: "#d97706", busy: "#dc2626", offline: "#6b7280" };

export function AvatarView({ avatar, groupColor }: { avatar: Omit<Component<"Avatar">, "id" | "component">; groupColor?: string | undefined }) {
  const { resolutions } = useVisualMedia();
  const { artifactId } = a2uiMediaSource(resolutions, "image", avatar);
  const size = avatarSizes[avatar.size];
  const radius = { circle: size / 2, rounded: 9, square: 0 }[avatar.shape];
  const color = avatar.color ?? groupColor;
  const initials = <Text className="font-medium text-foreground" style={{ color: color ? textOnHex(color) : undefined }}>{avatarInitials(avatar.name)}</Text>;
  return <View accessible accessibilityRole="image" accessibilityLabel={avatar.status ? `${avatar.name}, ${avatar.status}` : avatar.name}
    style={{ width: size, height: size }}>
    <View className="items-center justify-center overflow-hidden bg-muted" style={{ width: size, height: size, borderRadius: radius, backgroundColor: color }}>
      {artifactId ? <ArtifactImage id={artifactId} alt="" style={{ width: size, height: size }} fallback={initials} /> : initials}
    </View>
    {avatar.status && <View className="absolute right-0 bottom-0 size-3 rounded-full border-2 border-background"
      style={{ backgroundColor: statusColors[avatar.status] }} />}
  </View>;
}

export function ProgressRingView({ component }: { component: Component<"ProgressRing"> }) {
  const theme = useTheme();
  const { primary } = useVisualScope();
  const size = typeof component.size === "number" ? component.size : ringSizes[component.size];
  const width = component.thickness ?? 6;
  const radius = (size - width) / 2;
  const length = 2 * Math.PI * radius;
  return <View accessible accessibilityRole="progressbar" accessibilityLabel={component.label}
    accessibilityValue={{ min: 0, max: 100, now: component.value }} className="self-start items-center gap-1">
    <View className="items-center justify-center" style={{ width: size, height: size }}>
      <Svg width={size} height={size} style={{ position: "absolute" }}>
        <Circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={theme.muted} strokeWidth={width} />
        <Circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={component.color ?? primary ?? theme.primary}
          strokeWidth={width} strokeDasharray={[length, length]} strokeDashoffset={length * (1 - component.value / 100)}
          rotation={-90} originX={size / 2} originY={size / 2} />
      </Svg>
      <Text className="text-xs text-foreground">{component.value}%</Text>
    </View>
    <Text className="text-foreground">{component.label}</Text>
  </View>;
}

export function CountdownView({ component }: { component: Component<"Countdown"> }) {
  const end = Date.parse(component.target);
  const [now, setNow] = useState(Date.now);
  useEffect(() => watchCountdown(end, setNow), [end]);
  const text = countdownText(end - now, component.format, component.finishedText);
  return <Text accessibilityRole="timer" className="text-foreground" style={{ color: component.color }}>
    {component.label ? `${component.label} ` : ""}<Text className="font-semibold">{text}</Text>
  </Text>;
}
