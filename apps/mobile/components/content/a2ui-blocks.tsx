import { ARTIFACT_INLINE_MAX_BYTES, comparisonColumns, isArtifactImage, type A2uiImage, type a2uiCatalog } from "@ownbot/contracts";
import { useQuery } from "@tanstack/react-query";
import { Image, Text, View } from "react-native";
import { foregroundRequest } from "../../lib/api/host";
import { base64 } from "../../lib/content/base64";
import { useSession } from "../../lib/session/session";
import { Icon } from "../shared/icon";
import { ChartView, Trend } from "./a2ui-chart";
import { DataTable } from "./data-table";
import { WebLink } from "./primitives";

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
    : <Text className="text-muted-foreground">{alt}</Text>;
}

export function Media({ image, link }: { image?: A2uiImage | undefined; link?: { label: string; url: string } | undefined }) {
  return <>
    {image && ("artifactId" in image ? <ArtifactImage id={image.artifactId} alt={image.alt} />
      : <WebLink label={image.alt} url={image.url} />)}
    {link && <WebLink {...link} />}
  </>;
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
