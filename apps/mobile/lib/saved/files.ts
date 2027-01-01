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
      if (entry.name.endsWith(".tmp")) {
        // A headless task can still be checking its session before moving the file.
        const modified = entry.lastModified;
        if (modified !== null && Date.now() - modified > 60 * 60 * 1_000) entry.delete();
        return [];
      }
      return [{ name: entry.name, size: entry.size }];
    }) : [],
    read: (name) => file(name).text(),
    readSync: (name) => file(name).textSync(),
    async write(name, bytes, lifetime, canCommit) {
      folder.create({ idempotent: true, intermediates: true });
      const temporaryName = `${name}.${uuid.v4()}.tmp`;
      const temporary = file(temporaryName);
      try {
        temporary.create();
        await temporary.write(bytes);
        const allowed = !lifetime.aborted && (!canCommit || await canCommit());
        if (!allowed || lifetime.aborted) return false;
        await temporary.move(file(name));
        return true;
      } finally {
        const leftover = file(temporaryName);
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
