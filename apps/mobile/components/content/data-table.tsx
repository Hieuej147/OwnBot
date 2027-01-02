import { tableRowOrder, type TableRow, type TableSort } from "@ownbot/client-core";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, ScrollView, View, useWindowDimensions } from "react-native";
import { Text, TextInput } from "../shared/text";
import { Button } from "../shared/button";
import { Icon } from "../shared/icon";

export function DataTable({ title, columns, rows, renderDetail, pageSize = 30 }: {
  title: string; columns: string[]; rows: TableRow[]; renderDetail?: (index: number) => ReactNode; pageSize?: number | undefined;
}) {
  const { fontScale } = useWindowDimensions();
  const [frameWidth, setFrameWidth] = useState(0);
  // Columns share the frame when they fit and scroll sideways when they do not.
  const width = Math.max(Math.round(111 * Math.min(fontScale, 1.45)), Math.floor((frameWidth - 2) / columns.length));
  const [sort, setSort] = useState<TableSort>();
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(0);
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(new Map());
  const order = useMemo(() => tableRowOrder(rows, filter, sort), [rows, filter, sort]);
  const last = Math.max(0, Math.ceil(order.length / pageSize) - 1);
  const activePage = Math.min(page, last);
  const pageRows = order.slice(activePage * pageSize, (activePage + 1) * pageSize);
  const measure = (key: string, height: number) => setHeights((previous) =>
    previous.get(key) === height ? previous : new Map(previous).set(key, height));

  function cellRow(index: number, pinned: boolean) {
    const row = rows[index];
    const key = index < 0 ? "header" : String(index);
    const values = row ? [row.label, ...row.values] : columns;
    const height = Math.max(48, heights.get(key + "-left") ?? 0, heights.get(key + "-right") ?? 0);
    const first = pinned ? 0 : 1;
    return <View key={key} className={row ? "bg-card" : "bg-muted"} style={{ minHeight: height }}>
      <View onLayout={(event) => measure(key + (pinned ? "-left" : "-right"), event.nativeEvent.layout.height)}
        className="flex-row">
        {values.slice(first, pinned ? 1 : undefined).map((value, offset) => {
          const column = first + offset;
          const direction = sort?.column === column ? sort.direction : undefined;
          if (row) return <View key={column} className="min-h-12 justify-center border-r border-border p-2" style={{ width }}>
            <Text selectable className={pinned ? "font-semibold text-foreground" : "text-foreground"}>{String(value).trim()}</Text>
            {pinned && renderDetail?.(index)}
          </View>;
          return <Pressable key={column} accessibilityRole="button"
            accessibilityLabel={`Sort by ${value || "row name"}${direction ? `, ${direction}` : ""}`}
            className="min-h-12 flex-row items-center justify-between gap-1 border-r border-border p-2 active:opacity-70" style={{ width }} onPress={() => {
              setPage(0);
              setSort(sort?.column !== column ? { column, direction: "ascending" }
                : direction === "ascending" ? { column, direction: "descending" } : undefined);
            }}>
            <Text className="shrink font-semibold text-foreground">{value}</Text>
            {direction && <Icon name={direction === "ascending" ? "arrowUp" : "arrowDown"} size={16} className="text-muted-foreground" />}
          </Pressable>;
        })}
      </View>
      <View className="absolute inset-x-0 bottom-0 h-px bg-border" />
    </View>;
  }

  return <View className="gap-2">
    {rows.length > 8 && <TextInput accessibilityLabel={`Filter ${title}`} placeholder="Filter rows" value={filter}
      placeholderTextColorClassName="accent-muted-foreground" className="min-h-12 rounded-lg border border-border px-3 text-base text-foreground"
      onChangeText={(value) => { setFilter(value); setPage(0); }} />}
    <View className="flex-row items-start overflow-hidden rounded-lg border border-border"
      onLayout={({ nativeEvent }) => setFrameWidth(nativeEvent.layout.width)}>
      <View>{cellRow(-1, true)}{pageRows.map((index) => cellRow(index, true))}</View>
      <ScrollView horizontal nestedScrollEnabled keyboardShouldPersistTaps="handled" className="flex-1" showsHorizontalScrollIndicator={false}>
        <View>{cellRow(-1, false)}{pageRows.map((index) => cellRow(index, false))}</View>
      </ScrollView>
    </View>
    {!order.length && <Text accessibilityLiveRegion="polite" className="text-muted-foreground">
      {rows.length ? "No matching rows." : "No data."}
    </Text>}
    {last > 0 && <View className="flex-row flex-wrap items-center gap-2">
      <Button label="Previous rows" secondary disabled={activePage === 0} onPress={() => setPage(activePage - 1)} />
      <Text accessibilityLiveRegion="polite" className="text-muted-foreground">
        {activePage * pageSize + 1}–{Math.min((activePage + 1) * pageSize, order.length)} of {order.length}
      </Text>
      <Button label="Next rows" secondary disabled={activePage === last} onPress={() => setPage(activePage + 1)} />
    </View>}
  </View>;
}
