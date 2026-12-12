import { uuid } from "expo";
import { Directory, File, Paths } from "expo-file-system";
import { createSavedChats, createSavedQueue, type SavedFiles } from "./saved-chats";

const namespace = "dacf1bfd-a534-4475-b231-7be6da461755";
/** Everything below is removed when the session ends. */
export const savedRoot = () => new Directory(Paths.cache, "ownbot-saved-v1");
const enqueue = createSavedQueue();

export function savedChatsFor(origin: string, userId: string, signal: AbortSignal) {
  const folder = new Directory(savedRoot(), uuid.v5(JSON.stringify([origin, userId]), namespace));
  const file = (name: string) => new File(folder, name);
  const files: SavedFiles = {
    list: () => folder.exists ? folder.list().flatMap((entry) => {
      if (!(entry instanceof File)) return [];
      if (entry.name.endsWith(".tmp")) { entry.delete(); return []; }
      return [{ name: entry.name, size: entry.size }];
    }) : [],
    read: (name) => file(name).text(),
    async write(name, bytes, lifetime) {
      folder.create({ idempotent: true, intermediates: true });
      const temporary = file(`${name}.tmp`);
      try {
        temporary.create();
        await temporary.write(bytes);
        if (!lifetime.aborted) await temporary.move(file(name));
      } finally {
        const leftover = file(`${name}.tmp`);
        if (leftover.exists) leftover.delete();
      }
    },
    rename: (from, to) => file(from).rename(to),
    remove(name) {
      const entry = file(name);
      if (entry.exists) entry.delete();
    },
  };
  return createSavedChats(files, signal, enqueue);
}

export async function clearSavedChats() {
  // Use the same queue as writes, while surfacing a native deletion failure to the session.
  const result = await enqueue(() => {
    const directory = savedRoot();
    if (directory.exists) directory.delete();
    return true;
  });
  if (!result) throw new Error("Could not remove saved chats.");
}
