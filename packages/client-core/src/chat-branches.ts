type BranchEntry<Message extends { id: string }> = { parentId: string | null; message: Message };

export function chatBranch<Message extends { id: string }>(entries: readonly BranchEntry<Message>[], headId: string | null | undefined) {
  const byId = new Map(entries.map((entry) => [entry.message.id, entry]));
  const branch: Message[] = [];
  for (let id = headId; id;) {
    const entry = byId.get(id);
    if (!entry) break;
    branch.push(entry.message);
    byId.delete(id);
    id = entry.parentId;
  }
  return branch.reverse();
}

/** Select the latest stored descendant so switching shows the rest of that version's conversation. */
export function chatBranchHead<Message extends { id: string }>(entries: readonly BranchEntry<Message>[], messageId: string) {
  const descendants = new Set([messageId]);
  let head = messageId;
  for (const { parentId, message } of entries) {
    if (parentId !== null && descendants.has(parentId)) {
      descendants.add(message.id);
      head = message.id;
    }
  }
  return head;
}

export function chatSiblingVersions<Message extends { id: string; role: string }>(entries: readonly BranchEntry<Message>[]) {
  const groups = new Map<string | null, Map<string, string[]>>();
  for (const { parentId, message } of entries) {
    const roles = groups.get(parentId) ?? new Map<string, string[]>();
    groups.set(parentId, roles);
    const ids = roles.get(message.role) ?? [];
    roles.set(message.role, ids);
    ids.push(message.id);
  }
  const versions = new Map<string, { index: number; count: number; previous?: string; next?: string }>();
  for (const roles of groups.values()) for (const ids of roles.values()) {
    if (ids.length < 2) continue;
    ids.forEach((id, index) => versions.set(id, { index: index + 1, count: ids.length, previous: ids[index - 1], next: ids[index + 1] }));
  }
  return versions;
}
