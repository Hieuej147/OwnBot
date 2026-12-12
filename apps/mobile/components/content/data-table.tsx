import { tableRowOrder, type TableRow, type TableSort } from "@ownbot/client-core";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from "react-native";
import { useTheme } from "../../lib/appearance/theme";
import { Button } from "../shared/button";
import { Icon } from "../shared/icon";

const pageSize = 30;

export function DataTable({ title, columns, rows, renderDetail }: {
  title: string; columns: string[]; rows: TableRow[]; renderDetail?: (index: number) => ReactNode;
}) {
  const theme = useTheme();
  const { fontScale } = useWindowDimensions();
  const width = Math.round(111 * Math.min(fontScale, 1.45));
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
    return <View key={key} style={{ minHeight: height, backgroundColor: row ? theme.card : theme.muted }}>
      <View onLayout={(event) => measure(key + (pinned ? "-left" : "-right"), event.nativeEvent.layout.height)}
        style={styles.cells}>
        {values.slice(first, pinned ? 1 : undefined).map((value, offset) => {
          const column = first + offset;
          const direction = sort?.column === column ? sort.direction : undefined;
          const borderStyle = { borderColor: theme.border, width };
          if (row) return <View key={column} style={[styles.cell, borderStyle]}>
            <Text selectable style={{ color: theme.text, fontWeight: pinned ? "600" : "400" }}>{String(value).trim()}</Text>
            {pinned && renderDetail?.(index)}
          </View>;
          return <Pressable key={column} accessibilityRole="button"
            accessibilityLabel={`Sort by ${value}${direction ? `, ${direction}` : ""}`}
            style={[styles.cell, styles.sort, borderStyle]} onPress={() => {
              setPage(0);
              setSort(sort?.column !== column ? { column, direction: "ascending" }
                : direction === "ascending" ? { column, direction: "descending" } : undefined);
            }}>
            <Text style={{ color: theme.text, fontWeight: "600", flexShrink: 1 }}>{value}</Text>
            {direction && <Icon name={direction === "ascending" ? "arrowUp" : "arrowDown"} size={16} color={theme.secondary} />}
          </Pressable>;
        })}
      </View>
      <View style={{ position: "absolute", bottom: 0, left: 0, right: 0, backgroundColor: theme.border, height: StyleSheet.hairlineWidth }} />
    </View>;
  }

  return <View style={styles.table}>
    {rows.length > 8 && <TextInput accessibilityLabel={`Filter ${title}`} placeholder="Filter rows" value={filter}
      placeholderTextColor={theme.secondary} style={[styles.filter, { color: theme.text, borderColor: theme.border }]}
      onChangeText={(value) => { setFilter(value); setPage(0); }} />}
    <View style={[styles.frame, { borderColor: theme.border }]}>
      <View>{cellRow(-1, true)}{pageRows.map((index) => cellRow(index, true))}</View>
      <ScrollView horizontal nestedScrollEnabled keyboardShouldPersistTaps="handled" style={styles.scroll} contentContainerStyle={styles.scrolled}>
        <View>{cellRow(-1, false)}{pageRows.map((index) => cellRow(index, false))}</View>
      </ScrollView>
    </View>
    {!order.length && <Text accessibilityLiveRegion="polite" style={{ color: theme.secondary }}>
      {rows.length ? "No matching rows." : "No data."}
    </Text>}
    {last > 0 && <View style={styles.pages}>
      <Button label="Previous rows" secondary disabled={activePage === 0} onPress={() => setPage(activePage - 1)} />
      <Text accessibilityLiveRegion="polite" style={{ color: theme.secondary }}>
        {activePage * pageSize + 1}–{Math.min((activePage + 1) * pageSize, order.length)} of {order.length}
      </Text>
      <Button label="Next rows" secondary disabled={activePage === last} onPress={() => setPage(activePage + 1)} />
    </View>}
  </View>;
}

const styles = StyleSheet.create({
  table: { gap: 8 },
  frame: { flexDirection: "row", alignItems: "flex-start", borderWidth: 1, borderRadius: 8, overflow: "hidden" },
  cells: { flexDirection: "row" },
  cell: { padding: 8, minHeight: 48, borderRightWidth: StyleSheet.hairlineWidth, justifyContent: "center" },
  sort: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 4 },
  scroll: { flex: 1 },
  scrolled: { paddingBottom: 4 },
  filter: { minHeight: 48, fontSize: 16, borderWidth: 1, borderRadius: 8, paddingHorizontal: 12 },
  pages: { flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" },
});
