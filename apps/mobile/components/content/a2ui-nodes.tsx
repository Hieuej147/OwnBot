import { videoEmbedUrl } from "@ownbot/client-core";
import { a2uiMediaSource, type A2uiRenderNode } from "@ownbot/contracts";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { Icon, type IconName } from "../shared/icon";
import { CatalogBlock, ImageGallery, Media, MediaPlaceholder } from "./a2ui-blocks";
import { ActionButton, FormField, useBoundText, useCustomValue } from "./a2ui-form";
import { HtmlView, useDraftReply } from "./html-view";
import { CodeBlock, Disclosure, WebLink } from "./primitives";
import { ArtifactPlayer } from "./artifact-player";
import { VideoPlayer } from "./video-player";
import { useVisualMedia, useVisualScope } from "./visual-scope";

// Tailwind finds only complete class names.
const gaps = { none: "gap-0", small: "gap-2", medium: "gap-3", large: "gap-5" };
const paddings = { none: "p-0", small: "p-2", medium: "p-3", large: "p-5" };
const alignments = { start: "items-start", center: "items-center", end: "items-end", stretch: "items-stretch" };
const justifications = { start: "justify-start", center: "justify-center", end: "justify-end", spaceBetween: "justify-between",
  spaceAround: "justify-around", spaceEvenly: "justify-evenly" };
const textStyles = {
  h1: "text-2xl font-semibold text-foreground", h2: "text-xl font-semibold text-foreground", h3: "text-lg font-semibold text-foreground",
  h4: "text-base font-semibold text-foreground", h5: "text-sm font-semibold text-foreground",
  body: "text-base text-foreground", caption: "text-sm text-muted-foreground",
};
const box = "rounded-lg border border-border bg-card";
const statuses = { done: "Done", current: "Current", todo: "To do" };

function entries(children: A2uiRenderNode[]) {
  const counts = new Map<string, number>();
  return children.map((node) => {
    const { id } = node.component;
    const occurrence = counts.get(id) ?? 0;
    counts.set(id, occurrence + 1);
    return { node, key: `${id}:${occurrence}` };
  });
}

function Children({ children, webUrl }: { children: A2uiRenderNode[]; webUrl: string }) {
  return entries(children).map(({ node, key }) => <A2uiNode key={key} node={node} webUrl={webUrl} />);
}

function Tabs({ children, titles, webUrl }: { children: A2uiRenderNode[]; titles: string[]; webUrl: string }) {
  const nodes = entries(children);
  const [selection, setSelection] = useState<string>();
  const active = nodes.find(({ key }) => key === selection) ?? nodes[0];
  if (!active) return null;
  if (selection !== undefined && active.key !== selection) setSelection(active.key);
  return <View className="gap-2">
    <ScrollView horizontal keyboardShouldPersistTaps="handled" className="border-b border-border">
      {nodes.map(({ key }, index) => <Pressable key={key} accessibilityRole="tab" accessibilityState={{ selected: key === active.key }}
        onPress={() => setSelection(key)} className={`min-h-12 min-w-12 justify-center p-2.5 active:opacity-70 ${
          key === active.key ? "bg-muted" : "bg-card"}`}>
        <Text className={key === active.key ? "font-semibold text-foreground" : "text-foreground"}>{titles[index]}</Text>
      </Pressable>)}
    </ScrollView>
    <A2uiNode key={active.key} node={active.node} webUrl={webUrl} />
  </View>;
}

/** Rows of one or two items. A phone has no room for row spans, so each item takes its own height. */
function Grid({ children, columns, gap, webUrl }: { children: A2uiRenderNode[]; columns: 1 | 2; gap: string; webUrl: string }) {
  if (columns === 1) return <View className={gap}><Children children={children} webUrl={webUrl} /></View>;
  const rows: ReturnType<typeof entries>[] = [];
  let open = false;
  for (const entry of entries(children)) {
    const wide = (entry.node.placement?.colSpan ?? 1) > 1;
    if (open && !wide) rows.at(-1)!.push(entry);
    else rows.push([entry]);
    open = !open && !wide;
  }
  return <View className={gap}>
    {rows.map((row) => <View key={row[0]!.key} className={`flex-row ${gap}`}>
      {row.map(({ node, key }) => <View key={key} className="flex-1"><A2uiNode node={node} webUrl={webUrl} /></View>)}
    </View>)}
  </View>;
}

function BoundText({ node }: { node: A2uiRenderNode & { component: Extract<A2uiRenderNode["component"], { component: "Text" }> } }) {
  const { text, variant = "body" } = node.component;
  const value = useBoundText(node.valuePath, text);
  const heading = variant !== "caption" && variant !== "body";
  return <Text selectable accessibilityRole={heading ? "header" : "text"} className={textStyles[variant]}>{value}</Text>;
}

function CustomBlock({ component, path }: { component: Extract<A2uiRenderNode["component"], { component: "Custom" }>; path: string | undefined }) {
  const { near, botId, revision } = useVisualScope();
  const field = useCustomValue(path, component.value);
  return <View className="overflow-hidden rounded-xl border border-border bg-card">
    <HtmlView title={component.title} html={component.html} revision={revision} height={component.height} visible={near} botId={botId}
      fallback={component.title} custom={{ data: component.data, ...field }} />
  </View>;
}

function FollowUpChips({ items }: Pick<Extract<A2uiRenderNode["component"], { component: "FollowUpChips" }>, "items">) {
  const draftReply = useDraftReply();
  return <View accessibilityLabel="Suggested replies" className="flex-row flex-wrap gap-2">
    {items.map(({ label, reply }, index) => <Pressable key={index} accessibilityRole="button" onPress={() => draftReply(reply)}
      className="min-h-12 max-w-full justify-center rounded-full border border-border px-3 py-1.5 active:bg-muted">
      <Text className="text-sm text-foreground">{label}</Text>
    </Pressable>)}
  </View>;
}

function PlaybackMedia({ component }: { component: Extract<A2uiRenderNode["component"], { component: "Video" | "AudioPlayer" }> }) {
  const { resolutions } = useVisualMedia();
  const kind = component.component === "Video" ? "video" : "audio";
  const { artifactId, source } = a2uiMediaSource(resolutions, kind, component);
  const embed = kind === "video" && !artifactId && component.url ? videoEmbedUrl(component.url) : undefined;
  if (embed && component.url) return <VideoPlayer embed={embed} url={component.url} />;
  const title = kind === "video" ? "Video" : "Audio";
  const alt = component.component === "AudioPlayer" ? component.description : undefined;
  return <View className="gap-1">
    {artifactId ? <ArtifactPlayer key={artifactId} id={artifactId} kind={kind} title={title} description={alt} />
      : <MediaPlaceholder title={title} alt={alt} />}
    {source && <WebLink {...source} />}
  </View>;
}

export function A2uiNode({ node, webUrl }: { node: A2uiRenderNode; webUrl: string }) {
  const { component, children } = node;
  const contents = <Children children={children} webUrl={webUrl} />;
  switch (component.component) {
    case "FollowUpChips": return <FollowUpChips items={component.items} />;
    case "Column":
    case "Row":
      return <View className={[gaps[component.gap ?? "medium"], alignments[component.align ?? "stretch"],
        justifications[component.justify ?? "start"],
        component.component === "Column" ? paddings[component.padding ?? "none"] : ""].join(" ")}>{contents}</View>;
    case "Card":
      return <View className={`${box} ${paddings[component.padding ?? "medium"]}`}>{contents}</View>;
    case "Grid":
      return <Grid children={children} columns={component.columnsNarrow ?? 1} gap={gaps[component.gap ?? "medium"]} webUrl={webUrl} />;
    case "List":
      return <View className={component.direction === "horizontal" ? "flex-row flex-wrap gap-2" : "gap-2"}>{contents}</View>;
    case "Text":
      return <BoundText node={{ ...node, component }} />;
    case "Divider":
      return <View className={component.axis === "vertical" ? "min-h-4 w-px bg-border" : "h-px self-stretch bg-border"} />;
    case "Image": {
      const { alt, artifactId, url } = component;
      return artifactId ? <Media image={{ artifactId, alt }} /> : url ? <Media image={{ url, alt }} /> : null;
    }
    case "Video":
    case "AudioPlayer":
      return <PlaybackMedia component={component} />;
    case "Icon": {
      const name: IconName = component.name === "warning" ? "alert" : component.name === "error" ? "close" : component.name;
      return <Icon name={name} className="text-muted-foreground" size={20} />;
    }
    case "Tabs":
      return <Tabs children={children} titles={component.tabs.map(({ title }) => title)} webUrl={webUrl} />;
    case "Link":
      return <WebLink label={`${component.label} (${new URL(component.url).hostname})`} url={component.url} />;
    case "Table":
      return <CatalogBlock block={{ template: "comparison", data: component.data }} />;
    case "Chart":
      return <CatalogBlock block={{ template: "chart", data: component.data }} />;
    case "Stats":
      return <CatalogBlock block={{ template: "stats", data: component.data }} />;
    case "Itinerary":
      return <CatalogBlock block={{ template: "itinerary", data: component.data }} />;
    case "Flow":
      return <CatalogBlock block={{ template: "flow", data: component.data }} />;
    case "ImageGallery":
      return <ImageGallery data={component.data} />;
    case "Progress":
      return <View accessible accessibilityRole="progressbar" accessibilityLabel={component.label}
        accessibilityValue={{ min: 0, max: 100, now: component.value }} className="gap-1.5">
        <Text className="text-foreground">{component.label} · {component.value}%</Text>
        <View className="h-2 rounded-full bg-muted">
          <View className="h-2 rounded-full bg-primary" style={{ width: `${component.value}%` }} />
        </View>
      </View>;
    case "Badge":
      return <Text className="self-start rounded-2xl border border-border bg-muted px-2 py-0.75 text-foreground">{component.label}</Text>;
    case "Alert": {
      const icons = { info: "info", success: "check", warning: "alert", error: "close" } as const;
      const tones = { info: "Information", success: "Success", warning: "Warning", error: "Error" };
      const error = component.tone === "error";
      const ink = error ? "text-destructive" : "text-muted-foreground";
      return <View accessibilityRole="alert" className={`flex-row gap-2 rounded-lg border bg-card p-2.5 ${error ? "border-destructive" : "border-muted-foreground"}`}>
        <Icon name={icons[component.tone]} className={ink} size={20} />
        <View className="flex-1 gap-1">
          <Text className={`font-semibold ${ink}`}>{component.title ?? tones[component.tone]}</Text>
          <Text className="text-foreground">{component.text}</Text>
        </View>
      </View>;
    }
    case "Steps":
      return <View className="gap-2">
        {component.items.map(({ status, label, time, detail }, index) => <View key={index} className="flex-row gap-2">
          {status === "done" ? <Icon name="check" className="text-muted-foreground" size={18} /> : <Text className="text-muted-foreground">{index + 1}.</Text>}
          <View className="flex-1">
            <Text className="font-semibold text-foreground">{label} <Text className="font-normal text-muted-foreground">{statuses[status]}</Text></Text>
            {time && <Text className="text-muted-foreground">{time}</Text>}
            {detail && <Text className="text-foreground">{detail}</Text>}
          </View>
        </View>)}
      </View>;
    case "Collapsible":
      return <Disclosure label={component.title} initiallyOpen={component.open ?? false}>{contents}</Disclosure>;
    case "Code":
      return <CodeBlock code={component.text} language={component.language} />;
    case "Custom":
      return <CustomBlock component={component} path={node.valuePath} />;
    case "Button":
      return <ActionButton component={component} children={children} />;
    case "TextField": case "ChoicePicker": case "CheckBox": case "Slider": case "DateTimeInput":
      return <FormField component={component} path={node.valuePath} />;
  }
}
