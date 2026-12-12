import type { A2uiRenderNode } from "@ownbot/contracts";
import { useState } from "react";
import { Pressable, ScrollView, Text, View, type ViewStyle } from "react-native";
import { useTheme } from "../../lib/appearance/theme";
import { Icon, type IconName } from "../shared/icon";
import { ArtifactImage, CatalogBlock, Title } from "./a2ui-blocks";
import { ActionButton, FormField, useBoundText } from "./a2ui-form";
import { CodeBlock, Disclosure, WebLink } from "./primitives";

const spacing = { none: 0, small: 8, medium: 12, large: 20 };
const alignItems = { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch" } as const;
const justifyContent = { start: "flex-start", center: "center", end: "flex-end", spaceBetween: "space-between",
  spaceAround: "space-around", spaceEvenly: "space-evenly" } as const;
const headingSizes = { h1: 22, h2: 20, h3: 18, h4: 16, h5: 15, body: 15, caption: 13 };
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
  const theme = useTheme();
  const nodes = entries(children);
  const [selection, setSelection] = useState<string>();
  const active = nodes.find(({ key }) => key === selection) ?? nodes[0];
  if (!active) return null;
  return <View style={{ gap: 8 }}>
    <ScrollView horizontal keyboardShouldPersistTaps="handled" style={{ borderBottomWidth: 1, borderColor: theme.border }}>
      {nodes.map(({ key }, index) => <Pressable key={key} accessibilityRole="tab" accessibilityState={{ selected: key === active.key }}
        onPress={() => setSelection(key)} style={{ minHeight: 48, minWidth: 48, justifyContent: "center", padding: 10,
          backgroundColor: key === active.key ? theme.muted : theme.card }}>
        <Text style={{ color: theme.text, fontWeight: key === active.key ? "600" : "400" }}>{titles[index]}</Text>
      </Pressable>)}
    </ScrollView>
    <A2uiNode key={active.key} node={active.node} webUrl={webUrl} />
  </View>;
}

function Grid({ children, columns, gap, webUrl }: { children: A2uiRenderNode[]; columns: 1 | 2; gap: number; webUrl: string }) {
  const [width, setWidth] = useState(0);
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(new Map());
  if (columns === 1) return <View style={{ gap }}><Children children={children} webUrl={webUrl} /></View>;
  const used: boolean[][] = [];
  const minHeights: number[] = [];
  let cursor = 0;
  const nodes = entries(children).map((entry) => {
    const colSpan = Math.min(2, entry.node.placement?.colSpan ?? 1);
    const rowSpan = entry.node.placement?.rowSpan ?? 1;
    const fits = (row: number, col: number) => col + colSpan <= 2 && Array.from({ length: rowSpan },
      (_, offset) => !(used[row + offset]?.[col] || (colSpan === 2 && used[row + offset]?.[col + 1]))).every(Boolean);
    while (!fits(Math.floor(cursor / 2), cursor % 2)) cursor++;
    const row = Math.floor(cursor / 2);
    const col = cursor % 2;
    const itemHeight = Math.max(1, ((heights.get(entry.key) ?? 1) - (rowSpan - 1) * gap) / rowSpan);
    for (let offset = 0; offset < rowSpan; offset++) {
      const occupied = used[row + offset] ??= [];
      occupied[col] = true;
      if (colSpan === 2) occupied[col + 1] = true;
      minHeights[row + offset] = Math.max(itemHeight, minHeights[row + offset] ?? 0);
    }
    cursor += colSpan;
    return { ...entry, row, col, colSpan };
  });
  const offsets = [0];
  for (const height of minHeights) offsets.push(offsets.at(-1)! + height + gap);
  const cell = Math.max(1, (width - gap) / 2);
  return <View onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)} style={{ height: Math.max(1, offsets.at(-1)! - gap) }}>
    {width > 0 && nodes.map(({ node, key, row, col, colSpan }) => <View key={key}
      onLayout={({ nativeEvent }) => {
        const { height } = nativeEvent.layout;
        setHeights((old) => old.get(key) === height ? old : new Map(old).set(key, height));
      }}
      style={{ position: "absolute", top: offsets[row], left: col * (cell + gap), width: cell * colSpan + gap * (colSpan - 1) }}>
      <A2uiNode node={node} webUrl={webUrl} />
    </View>)}
  </View>;
}

function BoundText({ node }: { node: A2uiRenderNode & { component: Extract<A2uiRenderNode["component"], { component: "Text" }> } }) {
  const theme = useTheme();
  const { text, variant = "body" } = node.component;
  const value = useBoundText(node.valuePath, text);
  const heading = variant !== "caption" && variant !== "body";
  return <Text selectable accessibilityRole={heading ? "header" : "text"} style={{ color: variant === "caption" ? theme.secondary : theme.text,
    fontSize: headingSizes[variant], fontWeight: heading ? "600" : "400" }}>{value}</Text>;
}

export function OpenOnWeb({ title, webUrl }: { title: string; webUrl: string }) {
  return <View style={{ gap: 4 }}><Title title={title} /><WebLink label="Open on the web" url={webUrl} /></View>;
}

export function A2uiNode({ node, webUrl }: { node: A2uiRenderNode; webUrl: string }) {
  const theme = useTheme();
  const { component, children } = node;
  const text = { color: theme.text };
  const muted = { color: theme.secondary };
  const contents = <Children children={children} webUrl={webUrl} />;
  const box: ViewStyle = { borderWidth: 1, borderColor: theme.border, backgroundColor: theme.card, borderRadius: 8 };
  switch (component.component) {
    case "Column":
    case "Row":
      return <View style={{
        gap: spacing[component.gap ?? "medium"], alignItems: alignItems[component.align ?? "stretch"],
        justifyContent: justifyContent[component.justify ?? "start"],
        padding: component.component === "Column" ? spacing[component.padding ?? "none"] : 0,
      }}>{contents}</View>;
    case "Card":
      return <View style={[box, { padding: spacing[component.padding ?? "medium"] }]}>{contents}</View>;
    case "Grid":
      return <Grid children={children} columns={component.columnsNarrow ?? 1} gap={spacing[component.gap ?? "medium"]} webUrl={webUrl} />;
    case "List":
      return <View style={{ gap: 8, ...(component.direction === "horizontal" ? { flexDirection: "row", flexWrap: "wrap" } : {}) }}>{contents}</View>;
    case "Text":
      return <BoundText node={{ ...node, component }} />;
    case "Divider":
      return <View style={component.axis === "vertical" ? { width: 1, minHeight: 16, backgroundColor: theme.border }
        : { height: 1, alignSelf: "stretch", backgroundColor: theme.border }} />;
    case "Image":
      return component.artifactId ? <ArtifactImage id={component.artifactId} alt={component.alt} />
        : component.url ? <WebLink label={component.alt} url={component.url} /> : null;
    case "Video":
    case "AudioPlayer": {
      const label = component.component === "Video" ? "Open video" : "Open audio";
      return <View>
        {component.component === "AudioPlayer" && component.description && <Text style={text}>{component.description}</Text>}
        <WebLink label={component.artifactId ? "Open on the web" : label} url={component.artifactId ? webUrl : component.url ?? webUrl} />
      </View>;
    }
    case "Icon": {
      const name: IconName = component.name === "warning" ? "alert" : component.name === "error" ? "close" : component.name;
      return <Icon name={name} color={theme.secondary} size={20} />;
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
    case "Progress":
      return <View accessible accessibilityRole="progressbar" accessibilityLabel={component.label}
        accessibilityValue={{ min: 0, max: 100, now: component.value }} style={{ gap: 5 }}>
        <Text style={text}>{component.label} · {component.value}%</Text>
        <View style={{ height: 8, backgroundColor: theme.muted, borderRadius: 4 }}>
          <View style={{ width: `${component.value}%`, height: 8, borderRadius: 4, backgroundColor: theme.primary }} />
        </View>
      </View>;
    case "Badge":
      return <Text style={[text, box, { alignSelf: "flex-start", backgroundColor: theme.muted, borderRadius: 16, paddingHorizontal: 8, paddingVertical: 3 }]}>{component.label}</Text>;
    case "Alert": {
      const icons = { info: "info", success: "check", warning: "alert", error: "close" } as const;
      const tones = { info: "Information", success: "Success", warning: "Warning", error: "Error" };
      const ink = component.tone === "error" ? theme.error : theme.secondary;
      return <View accessibilityRole="alert" style={[box, { padding: 10, flexDirection: "row", gap: 8, borderColor: ink }]}>
        <Icon name={icons[component.tone]} color={ink} size={20} />
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={{ color: ink, fontWeight: "600" }}>{component.title ?? tones[component.tone]}</Text>
          <Text style={text}>{component.text}</Text>
        </View>
      </View>;
    }
    case "Steps":
      return <View style={{ gap: 8 }}>
        {component.items.map(({ status, label, detail }, index) => <View key={index} style={{ flexDirection: "row", gap: 8 }}>
          {status === "done" ? <Icon name="check" color={theme.secondary} size={18} /> : <Text style={muted}>{index + 1}.</Text>}
          <View style={{ flex: 1 }}>
            <Text style={{ ...text, fontWeight: "600" }}>{label} <Text style={{ ...muted, fontWeight: "400" }}>{statuses[status]}</Text></Text>
            {detail && <Text style={text}>{detail}</Text>}
          </View>
        </View>)}
      </View>;
    case "Collapsible":
      return <Disclosure label={component.title} initiallyOpen={component.open ?? false}>{contents}</Disclosure>;
    case "Code":
      return <CodeBlock code={component.text} language={component.language} />;
    case "Custom":
      return <OpenOnWeb title={component.title} webUrl={webUrl} />;
    case "Button":
      return <ActionButton component={component} children={children} />;
    case "TextField": case "ChoicePicker": case "CheckBox": case "Slider": case "DateTimeInput":
      return <FormField component={component} path={node.valuePath} />;
  }
}
