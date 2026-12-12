import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

const rowEstimate = 44;
const overscan = 280;

export default function DataTable({ title, columns, count, renderRow }: {
  title: string; columns: string[]; count: number; renderRow: (index: number) => ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLTableSectionElement>(null);
  const measured = useRef(new Map<number, number>());
  const [, remeasure] = useState(0);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(360);
  const offset = [0];
  for (let index = 0; index < count; index++) offset.push(offset[index]! + (measured.current.get(index) ?? rowEstimate));
  const total = offset[count]!;
  const start = Math.max(0, offset.findIndex((y) => y >= Math.min(top, total) - overscan) - 1);
  const end = offset.findIndex((y) => y >= top + height + overscan);
  const last = end < 0 ? count : end;

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setHeight(element.clientHeight));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!body.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const index = Number(entry.target.getAttribute("data-row"));
        const size = entry.target.getBoundingClientRect().height;
        if (size > 0 && measured.current.get(index) !== size) {
          measured.current.set(index, size);
          changed = true;
        }
      }
      if (changed) remeasure((value) => value + 1);
    });
    for (const row of body.current.querySelectorAll("tr[data-row]")) observer.observe(row);
    return () => observer.disconnect();
  }, [start, last, renderRow]);

  function spacer(size: number) {
    return size > 0 && <tr aria-hidden="true"><td colSpan={columns.length} style={{ height: size }} /></tr>;
  }

  return <div ref={scroller} onScroll={(event) => setTop(event.currentTarget.scrollTop)} role="region" aria-label={title} tabIndex={0}
    className="max-h-96 overflow-auto rounded-md border border-border focus-visible:outline-2 focus-visible:outline-ring">
    <table aria-rowcount={count + 1} className="w-full table-fixed border-separate border-spacing-0 text-left text-sm"
      style={{ minWidth: `${columns.length * 6.5}rem` }}>
      <caption className="sr-only">{title}</caption>
      <thead className="sticky top-0 z-10 bg-muted text-muted-foreground">
        <tr aria-rowindex={1}>
          {columns.map((label, index) => <th key={index} scope="col" className="px-3 py-2 font-medium wrap-anywhere">{label}</th>)}
        </tr>
      </thead>
      <tbody ref={body}>
        {spacer(offset[start]!)}
        {Array.from({ length: last - start }, (_, index) => renderRow(start + index))}
        {spacer(total - offset[last]!)}
      </tbody>
    </table>
  </div>;
}
