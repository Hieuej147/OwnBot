import { useId, useState } from "react";
import { IconChevronDown } from "@tabler/icons-react";
import type { ThreadHistoryResponse } from "@ownbot/contracts";

type RoutineEvent = NonNullable<ThreadHistoryResponse["routineEvents"]>[number];
type RoutineMarker = { event: RoutineEvent; name: string | undefined; text: string; time: number };
type RoutineRow = [RoutineMarker, ...RoutineMarker[]];

function routineMarkers(events: readonly RoutineEvent[]): RoutineMarker[] {
  const names = new Map<string, string>();
  return [...events].sort((a, b) => a.seq - b.seq).map((event) => {
    if (event.name) names.set(event.routineId, event.name);
    const name = names.get(event.routineId);
    const routine = name ? `Routine "${name}"` : "A routine";
    const text = event.type === "routine.created" ? `${routine} was created`
      : event.type === "routine.updated" ? `${routine} was changed${event.enabled === false ? " and is paused" : ""}`
      : `${routine} ran`;
    return { event, name, text, time: Date.parse(event.createdAt) };
  }).sort((a, b) => a.time - b.time);
}

/** Anchor each marker after a displayed message, or before the first message at the null anchor. */
export function routineRowsByMessage(
  events: readonly RoutineEvent[] | undefined,
  messages: readonly { id: string; createdAt: Date }[],
  history: ThreadHistoryResponse["messages"] | undefined,
) {
  const byAnchor = new Map<string | null, RoutineRow[]>();
  if (!events?.length) return byAnchor;

  const storedTimes = new Map(history?.map(({ id, createdAt }) => [id, Date.parse(createdAt)]));
  const markers = routineMarkers(events);
  let index = 0;
  let anchor: string | null = null;

  function placeBefore(time: number) {
    const rows: RoutineRow[] = [];
    while (index < markers.length && markers[index]!.time < time) {
      const marker = markers[index++]!;
      const last = rows.at(-1);
      if (last && last[0].event.type === "routine.fired" && marker.event.type === "routine.fired"
        && last[0].event.routineId === marker.event.routineId) {
        last.push(marker);
      } else {
        rows.push([marker]);
      }
    }
    if (rows.length) byAnchor.set(anchor, rows);
  }

  for (const message of messages) {
    const stored = storedTimes.get(message.id);
    const time = stored !== undefined && Number.isFinite(stored) ? stored : message.createdAt.getTime();
    if (!Number.isFinite(time)) continue;
    placeBefore(time);
    anchor = message.id;
  }
  placeBefore(Infinity);
  return byAnchor;
}

// The first event's sequence keeps the key stable as more runs join the group.
const openGroups = new Map<string, boolean>();
const MAX_OPEN_GROUPS = 500;
const MARKER_STYLE = "flex flex-wrap items-center justify-center gap-x-2 py-1 text-xs text-muted-foreground";

function MarkerLine({ marker }: { marker: RoutineMarker }) {
  return <div className={MARKER_STYLE}>
    <span>{marker.text}</span>
    <time dateTime={marker.event.createdAt}>{new Date(marker.time).toLocaleString()}</time>
  </div>;
}

function RunGroup({ groupKey, row }: { groupKey: string; row: RoutineRow }) {
  const panelId = useId();
  const [open, setOpen] = useState(() => openGroups.has(groupKey));
  return <div className="flex flex-col items-center">
    <button type="button" className={`${MARKER_STYLE} rounded-sm hover:text-foreground`}
      aria-expanded={open} aria-controls={panelId} onClick={() => {
        if (open) openGroups.delete(groupKey);
        else {
          openGroups.set(groupKey, true);
          if (openGroups.size > MAX_OPEN_GROUPS) openGroups.delete(openGroups.keys().next().value!);
        }
        setOpen(!open);
      }}>
      {row[0].name ?? "A routine"} ran {row.length} times
      <IconChevronDown className={open ? "size-3 rotate-180" : "size-3"} aria-hidden="true" />
    </button>
    <div id={panelId} hidden={!open}>
      {open && row.map((marker) => <MarkerLine key={marker.event.seq} marker={marker} />)}
    </div>
  </div>;
}

export function RoutineRows({ rows, threadId }: { rows: RoutineRow[] | undefined; threadId: string | undefined }) {
  return rows?.map((row) => {
    const key = JSON.stringify([threadId, row[0].event.seq]);
    return row.length === 1 ? <MarkerLine key={key} marker={row[0]} /> : <RunGroup key={key} groupKey={key} row={row} />;
  });
}
