interface TaskLink {
  id: string;
  parentTaskId: string | null;
  dependsOn: readonly string[];
}

/** The parent waits for its new child. Its child's dependencies must have no path back to it. */
export function validAssignmentDependencies(
  tree: readonly TaskLink[], parentId: string, fromId: string, dependencies: readonly string[],
): boolean {
  const edges = new Map(tree.map((task) => [task.id, [...task.dependsOn]]));
  for (const task of tree) {
    if (task.parentTaskId) edges.get(task.parentTaskId)?.push(task.id);
  }
  if (dependencies.some((id) => !edges.has(id))) return false;
  const pending = [...dependencies];
  const seen = new Set<string>();
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (id === parentId || id === fromId) return false;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of edges.get(id) ?? []) pending.push(next);
  }
  return true;
}
