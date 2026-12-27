import { ARTIFACT_INLINE_MAX_BYTES, a2uiMediaSource, comparisonColumns, isArtifactImage, type A2uiFlow, type A2uiImage,
  type A2uiImageGallery, type a2uiCatalog } from "@ownbot/contracts";
import { layoutFlow } from "@ownbot/client-core";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Image, ScrollView, Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { foregroundRequest } from "../../lib/api/host";
import { useTheme } from "../../lib/appearance/theme";
import { base64 } from "../../lib/content/base64";
import { useSession } from "../../lib/session/session";
import { Icon } from "../shared/icon";
import { Button } from "../shared/button";
import { ChartView, Trend } from "./a2ui-chart";
import { DataTable } from "./data-table";
import { useVisualMedia } from "./visual-scope";
import { Disclosure, WebLink } from "./primitives";

export function Title({ title }: { title: string }) {
  return <Text accessibilityRole="header" className="text-lg font-semibold text-foreground">{title}</Text>;
}

export function ArtifactImage({ id, alt }: { id: string; alt: string }) {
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
    ? <Image accessible accessibilityLabel={alt} source={{ uri: image.data }} resizeMode="contain" className="h-40 w-full" />
    : <MediaPlaceholder alt={alt} loading={!image.isError} />;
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

export function CatalogBlock({ block }: { block: Block }) {
  const { template, data } = block;
  return <View className="gap-2">
    <Title title={data.title} />
    {template === "comparison" ? <DataTable title={data.title} columns={comparisonColumns(data)} rows={data.items}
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
