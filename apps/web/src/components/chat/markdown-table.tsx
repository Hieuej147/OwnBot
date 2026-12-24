import type { MarkdownTextPrimitiveProps } from "@assistant-ui/react-markdown";
import { nextTableSort, tableRowOrder, type TableSort } from "@ownbot/client-core";
import { IconArrowDown, IconArrowUp, IconArrowsSort, IconCopy, IconDownload } from "@tabler/icons-react";
import { Children, cloneElement, createContext, isValidElement, useContext, useMemo, useState,
  type ComponentProps, type ReactNode } from "react";
import { saveFile } from "../../lib/save-file";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { tableCsv } from "./a2ui-table";

type TableOverride = Exclude<NonNullable<MarkdownTextPrimitiveProps["components"]>["table"], string | undefined>;
type MarkdownTableProps = ComponentProps<TableOverride>;
type ElementProps = { children?: ReactNode; node?: TableNode; className?: string } &
  Pick<ComponentProps<"th">, "scope" | "aria-sort">;

type TableNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: { alt?: unknown };
  children?: TableNode[];
};

const elements = (children: ReactNode) =>
  Children.toArray(children).filter((child) => isValidElement<ElementProps>(child));
const plainText = (node?: TableNode): string => {
  if (node?.type === "text") return node.value ?? "";
  if (node?.tagName === "img") return String(node.properties?.alt ?? "");
  if (node?.tagName === "br") return "\n";
  return node?.children?.map(plainText).join("") ?? "";
};
const hasLink = (node?: TableNode): boolean =>
  node?.tagName === "a" || (node?.children?.some(hasLink) ?? false);

export const InteractiveTables = createContext(false);

export function MarkdownTable({ node, children, ...props }: MarkdownTableProps) {
  const interactive = useContext(InteractiveTables);
  const sections = interactive ? elements(children) : [];
  const head = sections.find((section) => section.type === "thead");
  const body = sections.find((section) => section.type === "tbody");
  const headerRow = elements(head?.props.children)[0];
  const rows = elements(body?.props.children);
  if (!head || !body || !headerRow || rows.length < 2) {
    return <div className="my-2 overflow-x-auto">
      <table {...props} className="border-collapse text-sm">{children}</table>
    </div>;
  }
  return <InteractiveTable tableProps={props} head={head} body={body} headerRow={headerRow} rows={rows} />;
}

type TableElement = ReturnType<typeof elements>[number];
const actionClass = "h-auto min-h-7 max-w-full whitespace-normal";
const sortClass = "flex items-center justify-between gap-1 px-3 py-2 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

function InteractiveTable({ tableProps, head, body, headerRow, rows }: {
  tableProps: Omit<MarkdownTableProps, "node" | "children">;
  head: TableElement; body: TableElement; headerRow: TableElement; rows: TableElement[];
}) {
  const [sort, setSort] = useState<TableSort>();
  const [query, setQuery] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const headers = elements(headerRow.props.children);
  const columns = headers.map((header) => plainText(header.props.node));
  const data = useMemo(() => rows.map((row) => {
    const [label = "", ...values] = elements(row.props.children).map((cell) => plainText(cell.props.node));
    return { label, values };
  }), [rows]);
  const filterable = rows.length >= 8;
  const order = useMemo(() => tableRowOrder(data, filterable ? query : "", sort), [data, filterable, query, sort]);
  const csv = () => tableCsv(columns, data, order);

  async function copyCsv() {
    try {
      await navigator.clipboard.writeText(csv());
      setCopyStatus("CSV copied.");
    } catch {
      setCopyStatus("Could not copy CSV.");
    }
  }

  const sortableHeaders = headers.map((header, index) => {
    const direction = sort?.column === index ? sort.direction : undefined;
    const Icon = direction === "ascending" ? IconArrowUp : direction === "descending" ? IconArrowDown : IconArrowsSort;
    const linked = hasLink(header.props.node);
    const label = columns[index]?.trim() || `Column ${index + 1}`;
    const control = <button type="button" aria-label={`Sort by ${label}`}
      className={linked ? sortClass : `w-full ${sortClass}`}
      onClick={() => setSort((previous) => nextTableSort(previous, index))}>
      {!linked && <span className="wrap-anywhere">{header.props.children}</span>}
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
    </button>;
    return cloneElement(header, {
      scope: "col",
      "aria-sort": direction,
      className: "min-w-26 bg-muted text-left font-medium first:sticky first:left-0 first:z-10",
    }, linked ? <div className="flex items-center justify-between pl-3">
      <span className="wrap-anywhere">{header.props.children}</span>{control}
    </div> : control);
  });

  return <div className="my-2 min-w-0 space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      {filterable && <Input type="search" aria-label="Filter table rows" placeholder="Filter rows" className="flex-[1_1_9rem]"
        value={query} onChange={(event) => setQuery(event.target.value)} />}
      <Button variant="outline" size="sm" className={actionClass} onClick={copyCsv}>
        <IconCopy aria-hidden="true" /> Copy CSV
      </Button>
      <Button variant="outline" size="sm" className={actionClass}
        onClick={() => saveFile(new Blob(["\uFEFF", csv()], { type: "text/csv;charset=utf-8" }), "table.csv")}>
        <IconDownload aria-hidden="true" /> Download CSV
      </Button>
    </div>
    <p role="status" className="sr-only">{copyStatus}</p>
    {filterable && query.trim() && <p role="status" className="text-xs text-muted-foreground">{order.length} matching rows</p>}
    <div role="region" aria-label="Markdown table" tabIndex={0}
      className="overflow-x-auto rounded-md border border-border focus-visible:outline-2 focus-visible:outline-ring">
      <table {...tableProps} className="w-full border-separate border-spacing-0 text-left text-sm
        [&_td]:border-0 [&_td]:border-t [&_td]:border-border [&_td]:px-3 [&_td]:py-2
        [&_td:first-child]:sticky [&_td:first-child]:left-0 [&_td:first-child]:z-[1] [&_td:first-child]:bg-card">
        {cloneElement(head, { className: "bg-muted text-muted-foreground" }, cloneElement(headerRow, {}, sortableHeaders))}
        {cloneElement(body, {}, order.map((index) => rows[index]))}
      </table>
    </div>
  </div>;
}
