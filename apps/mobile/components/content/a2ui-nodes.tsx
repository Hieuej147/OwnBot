import { videoEmbedUrl } from "@ownbot/client-core";
import { a2uiMediaSource, type A2uiRenderNode } from "@ownbot/contracts";
import { useRef, useState, type ComponentRef } from "react";
import { Modal, Pressable, ScrollView, View, useWindowDimensions } from "react-native";
import { Text } from "../shared/text";
import { Icon } from "../shared/icon";
import { AvatarView, CatalogBlock, CountdownView, ImageGallery, Media, MediaPlaceholder, PageControls, ProgressRingView, useVisualPages } from "./a2ui-blocks";
import { ActionButton, FormField, useBoundText, useCustomValue, useSurfaceEvent } from "./a2ui-form";
import { CatalogIcon, ColorPickerControl, RadioCardsControl, RatingControl, SegmentedControl, ToggleControl } from "./a2ui-controls";
import { HtmlView, useDraftReply } from "./html-view";
import { CodeBlock, Disclosure, WebLink } from "./primitives";
import { ArtifactPlayer } from "./artifact-player";
import { VideoPlayer } from "./video-player";
import { useVisualMedia, useVisualScope } from "./visual-scope";
import { useTheme } from "../../lib/appearance/theme";
import { Button } from "../shared/button";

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
  const { text, variant = "body", color } = node.component;
  const { primary } = useVisualScope();
  const value = useBoundText(node.valuePath, text);
  const heading = variant !== "caption" && variant !== "body";
  return <Text selectable accessibilityRole={heading ? "header" : "text"} style={{ color: color ?? (heading ? primary : undefined) }}
    className={textStyles[variant]}>{value}</Text>;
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

/** The app has no WebGL view yet, so a 3D model shows its description and source; the web client renders it. */
function Model3DCard({ component }: { component: Extract<A2uiRenderNode["component"], { component: "Model3D" }> }) {
  const { resolutions } = useVisualMedia();
  const { source } = a2uiMediaSource(resolutions, "model", component);
  return <View className="gap-1 rounded-md border border-border p-3">
    <View className="flex-row items-center gap-2">
      <Icon name="package" size={18} className="text-muted-foreground" />
      <Text className="font-semibold text-foreground">{component.alt || "3D model"}</Text>
    </View>
    <Text className="text-muted-foreground">Open this chat on the web to view and rotate the 3D model.</Text>
    {source && <WebLink label="Open model" url={source.url} />}
  </View>;
}

type Props = { node: A2uiRenderNode; webUrl: string };

function PagedNodes({ node, webUrl }: Props) {
  const { component, children } = node;
  const carousel = component.component === "Carousel";
  const size = carousel ? component.itemsPerView : component.component === "List" ? component.pageSize : undefined;
  const pages = useVisualPages(children.length, size);
  const visible = entries(children).slice(pages.start, pages.end);
  const horizontal = carousel || (component.component === "List" && component.direction === "horizontal");
  return <View className="gap-2">
    <View className={horizontal ? "flex-row flex-wrap gap-y-2" : "gap-2"}>
      {visible.map(({ node, key }) => <View key={key} className={horizontal ? "pr-2" : undefined}
        style={carousel ? { width: `${100 / size!}%` } : undefined}><A2uiNode node={node} webUrl={webUrl} /></View>)}
    </View>
    <PageControls pages={pages} dots={carousel ? component.showDots : undefined} color={carousel ? component.color : undefined} />
  </View>;
}

function AccordionNode({ node, webUrl }: Props) {
  const [selected, select] = useState<number[]>();
  if (node.component.component !== "Accordion") return null;
  const { items, allowMultiple, defaultOpen = [], color } = node.component;
  const defaults = defaultOpen.filter((index) => index < items.length);
  const open = selected ?? (allowMultiple ? defaults : defaults.slice(0, 1));
  return <View className={box}>
    {items.map(({ title }, index) => {
      const expanded = open.includes(index);
      const child = node.children[index];
      return <View key={index} className="border-b border-border px-3">
        <Pressable accessibilityRole="button" accessibilityState={{ expanded }} className="min-h-12 flex-row items-center gap-2"
          onPress={() => select(expanded ? open.filter((item) => item !== index) : allowMultiple ? [...open, index] : [index])}>
          <Icon name={expanded ? "down" : "right"} size={16} color={color} className="text-muted-foreground" />
          <Text className="shrink font-medium text-foreground" style={{ color }}>{title}</Text>
        </Pressable>
        {expanded && child && <View className="pb-3"><A2uiNode node={child} webUrl={webUrl} /></View>}
      </View>;
    })}
  </View>;
}

function OverlayNode({ node, webUrl }: Props) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState({ left: 12, bottom: 12 });
  const launcher = useRef<ComponentRef<typeof View>>(null);
  const { width, height } = useWindowDimensions();
  const [trigger, content] = node.children;
  if (!trigger || !content) return null;
  const target = trigger.component.component === "Button" ? trigger.children[0]?.component : trigger.component;
  const modal = node.component.component === "Modal";
  const label = target?.component === "Text" ? target.text : modal ? "Open dialog" : "Open popover";
  const panelWidth = Math.min(360, width - 24);
  const panelTop = Math.min(anchor.bottom + 4, height / 2);
  const panel = <View className={`${box} gap-2 p-3`} accessibilityViewIsModal>
    <Button label="Close" secondary onPress={() => setOpen(false)} />
    <A2uiNode node={content} webUrl={webUrl} />
  </View>;
  return <View ref={launcher} collapsable={false} className="gap-2">
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded: open }}
      onPress={() => {
        if (modal) setOpen(true);
        else launcher.current?.measureInWindow((x, y, _width, height) => {
          setAnchor({ left: x, bottom: y + height });
          setOpen(true);
        });
      }} className={`${box} min-h-12 self-start justify-center px-3`}>
      {target?.component === "Icon" ? <CatalogIcon name={target.name} color={target.color} />
        : target?.component === "Text" ? <Text className="text-foreground" style={{ color: target.color }}>{label}</Text>
          : <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
            <A2uiNode node={trigger} webUrl={webUrl} />
          </View>}
    </Pressable>
    <Modal transparent visible={open} onRequestClose={() => setOpen(false)}>
      {modal ? <View className="flex-1 justify-center bg-black/40 p-4">
        <ScrollView className="max-h-[85%]" keyboardShouldPersistTaps="handled" bounces={false}>{panel}</ScrollView>
      </View> : <View className="flex-1">
        <Pressable accessible={false} className="absolute inset-0" onPress={() => setOpen(false)} />
        <ScrollView keyboardShouldPersistTaps="handled" bounces={false}
          style={{ position: "absolute", width: panelWidth, top: panelTop, maxHeight: height - panelTop - 24,
            left: Math.max(12, Math.min(anchor.left, width - panelWidth - 12)) }}>{panel}</ScrollView>
      </View>}
    </Modal>
  </View>;
}

function TooltipNode({ node, webUrl }: Props) {
  const [open, setOpen] = useState(false);
  if (node.component.component !== "Tooltip") return null;
  return <View className="gap-1">
    <View className="flex-row items-center gap-2">
      <View className="shrink"><Children children={node.children} webUrl={webUrl} /></View>
      <Pressable accessibilityRole="button" accessibilityLabel="More information" accessibilityState={{ expanded: open }}
        hitSlop={12} className="min-h-10 min-w-10 items-center justify-center" onPress={() => setOpen(!open)}>
        <CatalogIcon name="info" color={node.component.color} />
      </Pressable>
    </View>
    {open && <Text className="self-start rounded-md bg-muted p-2 text-foreground" style={{ color: node.component.color }}>{node.component.text}</Text>}
  </View>;
}

function NavigationNode({ node }: Pick<Props, "node">) {
  const { component } = node;
  const action = useSurfaceEvent(component.id);
  const { primary } = useVisualScope();
  if (component.component !== "Menu" && component.component !== "Breadcrumb") return null;
  const menu = component.component === "Menu";
  return <View accessibilityRole="list" accessibilityLabel={menu ? "Menu" : "Breadcrumb"}
    className={menu ? `${box} gap-1 p-2` : "flex-row flex-wrap items-center gap-2"}>
    {component.items.map((item, index) => {
      const color = item.color ?? component.color ?? primary;
      const marker = "icon" in item ? item.icon : undefined;
      const event = item.action?.event;
      return <View key={index} className="shrink flex-row items-center gap-2">
        {!menu && index > 0 && <Text className="text-muted-foreground">/</Text>}
        {marker && <CatalogIcon name={marker} color={color} />}
        <View className="shrink">
          {item.url ? <WebLink label={`${item.label} (${new URL(item.url).hostname})`} url={item.url} color={color} />
            : event ? <Pressable accessibilityRole="button" disabled={action.disabled} onPress={() => action.send(event.name)}
              className="min-h-12 justify-center disabled:opacity-50"><Text className="text-foreground underline" style={{ color }}>{item.label}</Text></Pressable>
              : <Text className="text-foreground" style={{ color }}>{item.label}</Text>}
          {"description" in item && item.description && <Text className="text-sm text-muted-foreground">{item.description}</Text>}
        </View>
      </View>;
    })}
  </View>;
}

export function A2uiNode({ node, webUrl }: Props) {
  const { primary } = useVisualScope();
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
      return <View style={{ backgroundColor: component.background }} className={`${box} ${paddings[component.padding ?? "medium"]}`}>{contents}</View>;
    case "Grid":
      return <Grid children={children} columns={component.columnsNarrow ?? 1} gap={gaps[component.gap ?? "medium"]} webUrl={webUrl} />;
    case "List":
      return component.pageSize ? <PagedNodes node={node} webUrl={webUrl} />
        : <View className={component.direction === "horizontal" ? "flex-row flex-wrap gap-2" : "gap-2"}>{contents}</View>;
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
    case "Model3D":
      return <Model3DCard component={component} />;
    case "Icon":
      return <CatalogIcon name={component.name} color={component.color} size={20} />;
    case "Tabs":
      return <Tabs children={children} titles={component.tabs.map(({ title }) => title)} webUrl={webUrl} />;
    case "Link":
      return <WebLink label={`${component.label} (${new URL(component.url).hostname})`} url={component.url} color={component.color ?? primary} />;
    case "Table":
      return <CatalogBlock block={{ template: "comparison", data: component.data }} primary={primary} pageSize={component.pageSize} />;
    case "Chart":
      return <CatalogBlock block={{ template: "chart", data: component.data }} primary={primary} />;
    case "Stats":
      return <CatalogBlock block={{ template: "stats", data: component.data }} primary={primary} />;
    case "Itinerary":
      return <CatalogBlock block={{ template: "itinerary", data: component.data }} primary={primary} />;
    case "Flow":
      return <CatalogBlock block={{ template: "flow", data: component.data }} primary={primary} />;
    case "ImageGallery":
      return <ImageGallery data={component.data} />;
    case "Progress":
      return <View accessible accessibilityRole="progressbar" accessibilityLabel={component.label}
        accessibilityValue={{ min: 0, max: 100, now: component.value }} className="gap-1.5">
        <Text className="text-foreground">{component.label} · {component.value}%</Text>
        <View className="h-2 rounded-full bg-muted">
          <View className="h-2 rounded-full bg-primary" style={{ width: `${component.value}%`, backgroundColor: component.color ?? primary }} />
        </View>
      </View>;
    case "Badge":
      return <Text className="self-start rounded-2xl border border-border bg-muted px-2 py-0.75 text-foreground"
        style={{ color: component.color, borderColor: component.color }}>{component.label}</Text>;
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
    case "Toggle": return <ToggleControl component={component} path={node.valuePath} />;
    case "SegmentedControl": return <SegmentedControl component={component} path={node.valuePath} />;
    case "Rating": return <RatingControl component={component} path={node.valuePath} />;
    case "RadioCards": return <RadioCardsControl component={component} path={node.valuePath} />;
    case "ColorPicker": return <ColorPickerControl component={component} path={node.valuePath} />;
    case "Modal": case "Popover": return <OverlayNode node={node} webUrl={webUrl} />;
    case "Accordion": return <AccordionNode node={node} webUrl={webUrl} />;
    case "Carousel": return <PagedNodes node={node} webUrl={webUrl} />;
    case "Tooltip": return <TooltipNode node={node} webUrl={webUrl} />;
    case "Avatar": return <AvatarView avatar={component} />;
    case "AvatarGroup":
      return <View className="flex-row flex-wrap items-center gap-1.5">
        {component.items.slice(0, component.max).map((avatar, index) => <AvatarView key={index} avatar={avatar} groupColor={component.color} />)}
        {component.items.length > component.max && <Text accessibilityLabel={`${component.items.length - component.max} more people`}
          className="rounded-full bg-muted px-2 py-1 text-foreground" style={{ color: component.color }}>+{component.items.length - component.max}</Text>}
      </View>;
    case "ProgressRing": return <ProgressRingView component={component} />;
    case "Countdown": return <CountdownView component={component} />;
    case "Timeline": return <TimelineNode component={component} />;
    case "Quote":
      return <View className="gap-1 border-l-2 border-primary pl-3" style={{ borderColor: component.color ?? primary }}>
        <Text selectable className="text-foreground">{component.text}</Text>
        {component.author && <Text className="text-muted-foreground">{component.author}</Text>}
        {component.source && <WebLink {...component.source} />}
      </View>;
    case "Callout":
      return <View className="flex-row gap-2 rounded-lg border border-l-4 border-border bg-muted p-3"
        style={{ borderLeftColor: component.color ?? primary }}>
        {component.icon && <CatalogIcon name={component.icon} color={component.color ?? primary} />}
        <View className="flex-1">{component.title && <Text className="font-semibold text-foreground">{component.title}</Text>}
          <Text className="text-foreground">{component.text}</Text></View>
      </View>;
    case "TagGroup":
      return <View className="flex-row flex-wrap gap-1.5">
        {component.tags.map(({ label, color }, index) => <Text key={index} className="rounded-full border border-border bg-muted px-2 py-0.5 text-foreground"
          style={{ color: color ?? component.color, borderColor: color ?? component.color }}>{label}</Text>)}
      </View>;
    case "Breadcrumb": case "Menu": return <NavigationNode node={node} />;
  }
}

function TimelineNode({ component }: { component: Extract<A2uiRenderNode["component"], { component: "Timeline" }> }) {
  const { primary } = useVisualScope();
  const theme = useTheme();
  const horizontal = component.orientation === "horizontal";
  const items = component.items.map(({ title, time, text, icon, color }, index) => {
    const accent = color ?? component.color ?? primary ?? theme.primary;
    return <View key={index} className={`flex-row gap-2 border-l-2 pl-2 ${horizontal ? "w-44" : ""}`} style={{ borderColor: accent }}>
      {icon && <CatalogIcon name={icon} color={accent} />}
      <View className="flex-1"><Text className="font-semibold text-foreground">{title}</Text>
        {time && <Text className="text-muted-foreground">{time}</Text>}
        {text && <Text className="text-foreground">{text}</Text>}
      </View>
    </View>;
  });
  return horizontal ? <ScrollView horizontal contentContainerClassName="gap-3">{items}</ScrollView> : <View className="gap-3">{items}</View>;
}
