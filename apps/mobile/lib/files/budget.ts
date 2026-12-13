/** Files to delete, oldest first, so that the kept ones and the next one fit in `limit` bytes. */
export function filesToDelete<Entry extends { size: number; usedAt: number }>(entries: readonly Entry[], incoming: number, limit: number): Entry[] {
  let total = entries.reduce((sum, { size }) => sum + size, incoming);
  const removed: Entry[] = [];
  for (const entry of [...entries].sort((left, right) => left.usedAt - right.usedAt)) {
    if (total <= limit) break;
    removed.push(entry);
    total -= entry.size;
  }
  return removed;
}
