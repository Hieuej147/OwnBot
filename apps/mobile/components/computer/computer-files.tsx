import { MOBILE_WORKSPACE_DOWNLOAD_MAX_BYTES, type BotOverview } from "@ownbot/contracts";
import { shareAsync } from "expo-sharing";
import { useState } from "react";
import { RefreshControl, ScrollView } from "react-native";
import { Text } from "../shared/text";
import { showInitialLoading } from "../../lib/appearance/initial-loading";
import { workspaceFilePath } from "../../lib/computer/api";
import { useWorkspace } from "../../lib/computer/queries";
import { downloadWorkspaceFile } from "../../lib/files/downloads";
import { useSession } from "../../lib/session/session";
import { useSessionServices } from "../../lib/session/session-root";
import { formatSize } from "../chat/attachments";
import { Button } from "../shared/button";
import { Row, RowGroup } from "../shared/form";
import { Skeleton } from "../shared/skeleton";

/** The bot's workspace. A file opens through the phone's share panel. */
export function ComputerFiles({ bot }: { bot: BotOverview }) {
  const { request } = useSession();
  const { lifetime } = useSessionServices();
  const [folder, setFolder] = useState<string[]>([]);
  const [opening, setOpening] = useState<string>();
  const [error, setError] = useState<string>();
  const path = folder.join("/") || ".";
  const query = useWorkspace(bot.id, path);
  const { data, isError, isRefetching, refetch } = query;

  async function open(name: string) {
    const file = [...folder, name].join("/");
    setOpening(file);
    setError(undefined);
    try { await shareAsync(await downloadWorkspaceFile(request, workspaceFilePath(bot.id, file), name, lifetime), { dialogTitle: name }); }
    catch { if (!lifetime.aborted) setError(`Could not open ${name}. Try again.`); }
    finally { setOpening(undefined); }
  }

  return <ScrollView contentContainerClassName="gap-3 px-4 py-3" refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void refetch(); }} />}>
    <Text selectable className="text-sm text-muted-foreground">{folder.length ? `/workspace/${path}` : "/workspace"}</Text>
    {folder.length > 0 && <Button label="Up one folder" secondary onPress={() => setFolder(folder.slice(0, -1))} />}
    {error && <Text accessibilityRole="alert" className="text-destructive">{error}</Text>}
    {showInitialLoading(query) && <Skeleton label="Loading files" layout="files" />}
    {isError && <><Text accessibilityRole="alert" className="text-destructive">Could not list this folder.</Text><Button label="Retry" secondary onPress={() => { void refetch(); }} /></>}
    {data?.entries.length === 0 && <Text className="text-muted-foreground">This folder is empty.</Text>}
    {!!data?.entries.length && <RowGroup>{data.entries.map(({ path: name, type, size }) => {
      const tooLarge = (size ?? 0) > MOBILE_WORKSPACE_DOWNLOAD_MAX_BYTES;
      const busy = opening === [...folder, name].join("/");
      return <Row key={name} icon={type === "directory" ? "folder" : "file"} label={name} disabled={type === "other" || tooLarge || busy}
        detail={busy ? "Downloading…" : tooLarge ? "Too large to open here" : size === undefined ? undefined : formatSize(size)}
        onPress={() => { if (type === "directory") setFolder([...folder, name]); else void open(name); }} />;
    })}</RowGroup>}
    {data?.truncated && <Text className="text-sm text-muted-foreground">Showing the first {data.entries.length} entries.</Text>}
  </ScrollView>;
}
