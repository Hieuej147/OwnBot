type Cell = { y: number; height: number };

export function createMessageJump() {
  let target: string | undefined;
  let lastTarget: string | undefined;
  let released = false;
  let requested: { from: number; to: number } | undefined;

  return {
    select(id: string | undefined) {
      if (target !== id) requested = undefined;
      target = id;
      if (id !== undefined && id !== lastTarget) {
        lastTarget = id;
        released = false;
      }
    },
    release() { released = true; },
    holding() { return target !== undefined && !released; },
    offset({ indices, cells, offset, viewport, content }: {
      indices: ReadonlyMap<string, number>;
      cells: ReadonlyMap<string, Cell>;
      offset: number;
      viewport: number;
      content: number;
    }) {
      if (released || target === undefined || viewport <= 0 || content <= 0) return;
      const index = indices.get(target);
      if (index === undefined) {
        requested = undefined;
        return;
      }

      const cell = cells.get(target);
      let desired: number;
      if (cell) {
        // In an inverted list, the cell's trailing layout edge is its visual start.
        desired = cell.y + cell.height - viewport;
      } else {
        let before: { index: number; cell: Cell } | undefined;
        let after: { index: number; cell: Cell } | undefined;
        for (const [key, measured] of cells) {
          const measuredIndex = indices.get(key);
          if (measuredIndex === undefined) continue;
          if (measuredIndex < index && (!before || measuredIndex > before.index)) before = { index: measuredIndex, cell: measured };
          if (measuredIndex > index && (!after || measuredIndex < after.index)) after = { index: measuredIndex, cell: measured };
        }
        // Move to the measured edge so virtualization can lay out the next window.
        if (before) desired = before.cell.y + before.cell.height;
        else if (after) desired = after.cell.y - viewport;
        else return;
      }

      const to = Math.max(0, Math.min(desired, content - viewport));
      if (Math.abs(to - offset) < 1) {
        requested = undefined;
        return;
      }
      if (requested?.from === offset && requested.to === to) return;
      requested = { from: offset, to };
      return to;
    },
  };
}
