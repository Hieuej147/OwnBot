import { ARTIFACT_MAX_BYTES, isArtifactImage, type A2uiImage, type a2uiCatalog } from "@ownbot/contracts";
import { useQuery } from "@tanstack/react-query";
import { Image, Text, View } from "react-native";
import { foregroundRequest } from "../../lib/api/host";
import { useTheme } from "../../lib/appearance/theme";
import { base64 } from "../../lib/content/base64";
import { useSession } from "../../lib/session/session";
import { Icon } from "../shared/icon";
import { ChartView, Trend } from "./a2ui-chart";
import { DataTable } from "./data-table";
import { WebLink } from "./primitives";

export function Title({ title }: { title: string }) {
  const theme = useTheme();
  return <Text accessibilityRole="header" style={{ color: theme.text, fontSize: 17, fontWeight: "600" }}>{title}</Text>;
}

export function ArtifactImage({ id, alt }: { id: string; alt: string }) {
  const { foreground, request } = useSession();
  const theme = useTheme();
  const image = useQuery({
    queryKey: ["surface-image", id], enabled: !!foreground && !foreground.aborted,
    gcTime: 0, staleTime: Infinity, retry: false,
    async queryFn({ signal }) {
      if (!foreground) throw new Error("The app is in the background.");
      const response = await foregroundRequest(request, foreground)(`/api/artifacts/${encodeURIComponent(id)}/content?inline=1`, { signal });
      const mime = response.headers.get("content-type") ?? "";
      if (!response.ok || !isArtifactImage(mime) || Number(response.headers.get("content-length")) > ARTIFACT_MAX_BYTES) {
        await response.body?.cancel();
        throw new Error("Image unavailable.");
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > ARTIFACT_MAX_BYTES) throw new Error("Image unavailable.");
      return `data:${mime};base64,${base64(bytes)}`;
    },
  });
  return image.data
    ? <Image accessible accessibilityLabel={alt} source={{ uri: image.data }} resizeMode="contain" style={{ width: "100%", height: 160 }} />
    : <Text style={{ color: theme.secondary }}>{alt}</Text>;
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
  const theme = useTheme();
  const { template, data } = block;
  return <View style={{ gap: 8 }}>
    <Title title={data.title} />
    {template === "comparison" ? <DataTable title={data.title} columns={["Option", ...data.columns]} rows={data.items}
      renderDetail={(index) => <Media {...data.items[index]!} />} />
      : template === "chart" ? <ChartView chart={data} />
      : template === "stats" ? <>
        <Media {...data} />
        {data.items.map(({ label, value, detail, change, trend }, index) => <View key={index}
          style={{ borderWidth: 1, borderColor: theme.border, backgroundColor: theme.card, borderRadius: 8, padding: 12, gap: 4 }}>
          <Text style={{ color: theme.secondary }}>{label}</Text>
          <Text style={{ color: theme.text, fontWeight: "600", fontSize: 20 }}>{value}</Text>
          {change && <View accessible accessibilityLabel={`${trendLabels[change.direction]}, ${change.tone}, ${change.value}`}
            style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <Icon name={trendArrows[change.direction]} size={16} color={theme.secondary} />
            <Text style={{ color: change.tone === "bad" ? theme.error : theme.text, flexShrink: 1 }}>{change.value}</Text>
            <Icon name={change.tone === "good" ? "check" : change.tone === "bad" ? "close" : "minus"} size={15} color={theme.secondary} />
          </View>}
          {trend && <Trend values={trend} />}
          {detail && <Text style={{ color: theme.secondary }}>{detail}</Text>}
        </View>)}
      </> : <View style={{ borderLeftWidth: 1, borderColor: theme.border, paddingLeft: 12, gap: 12 }}>
        {data.stops.map((stop, index) => <View key={index} style={{ gap: 3 }}>
          <Text style={{ color: theme.secondary }}>{stop.time}</Text>
          <Text style={{ color: theme.text, fontWeight: "600" }}>{stop.label}</Text>
          {stop.detail && <Text style={{ color: theme.text }}>{stop.detail}</Text>}
          <Media {...stop} />
        </View>)}
      </View>}
  </View>;
}
