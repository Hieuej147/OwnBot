export interface RosterBot { id: string; pinned: boolean; position?: number; createdAt?: string }
export interface RosterPatch { id: string; pinned?: boolean; position?: number }
export interface RosterPlan<T> { bots: T[]; patches: RosterPatch[] }

/** Matches db/repos/bots.ts listBots: pinned DESC, position ASC, createdAt ASC. */
function compare(a: RosterBot, b: RosterBot): number {
  return Number(b.pinned) - Number(a.pinned)
    || (a.position ?? 0) - (b.position ?? 0) || (a.createdAt ?? "").localeCompare(b.createdAt ?? "");
}
export function pinPlan<T extends RosterBot>(bots: readonly T[], id: string): RosterPlan<T> {
  const bot = bots.find((item) => item.id === id);
  if (!bot) return { bots: [...bots], patches: [] };
  return { bots: bots.map((item) => item.id === id ? { ...item, pinned: !item.pinned } : item).sort(compare), patches: [{ id, pinned: !bot.pinned }] };
}
export function canMove(a: RosterBot, b: RosterBot): boolean { return a.pinned === b.pinned && a.id !== b.id; }
/** Reordering is limited to the server's position-sorted group; pinning changes groups. */
export function reorderPlan<T extends RosterBot>(bots: readonly T[], sourceId: string, targetId: string): RosterPlan<T> {
  const source = bots.find((bot) => bot.id === sourceId);
  const target = bots.find((bot) => bot.id === targetId);
  if (!source || !target || !canMove(source, target)) return { bots: [...bots], patches: [] };
  const group = bots.filter((bot) => bot.pinned === source.pinned);
  const next = [...group];
  next.splice(next.findIndex((bot) => bot.id === sourceId), 1);
  next.splice(group.findIndex((bot) => bot.id === targetId), 0, source);
  const positioned = next.map((bot, position) => ({ ...bot, position }));
  let index = 0;
  return {
    bots: bots.map((bot) => group.includes(bot) ? positioned[index++]! : bot),
    patches: positioned.filter((bot) => bot.position !== group.find((before) => before.id === bot.id)?.position).map(({ id, position }) => ({ id, position })),
  };
}
/** Restore roster fields and order while retaining unrelated edits, new bots, and removals. */
export function rollbackRoster<T extends RosterBot>(current: readonly T[], before: readonly T[], optimistic: readonly T[]): T[] {
  const restored = current.map((bot) => {
    const old = before.find((item) => item.id === bot.id);
    const expected = optimistic.find((item) => item.id === bot.id);
    if (!old || !expected) return bot;
    return { ...bot, ...(bot.pinned === expected.pinned ? { pinned: old.pinned } : {}), ...(bot.position === expected.position ? { position: old.position } : {}) };
  });
  return restored.sort((a, b) => {
    const ai = before.findIndex((bot) => bot.id === a.id); const bi = before.findIndex((bot) => bot.id === b.id);
    return (ai < 0 ? before.length : ai) - (bi < 0 ? before.length : bi);
  });
}
