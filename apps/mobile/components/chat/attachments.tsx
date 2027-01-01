import { isArtifactImage, type Attachment } from "@ownbot/contracts";
import { shareAsync } from "expo-sharing";
import { useEffect, useState } from "react";
import { ActivityIndicator, Image, Modal, Pressable, View } from "react-native";
import { Text } from "../shared/text";
import { downloadAttachment } from "../../lib/files/downloads";
import { useSession } from "../../lib/session/session";
import { useSessionServices } from "../../lib/session/session-root";
import { IconButton } from "../inbox/screen-header";
import { Icon } from "../shared/icon";
import { SafeArea } from "../shared/safe-area";

export function formatSize(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

export function Attachments({ files }: { files: readonly Attachment[] }) {
  return files.map((file) => isArtifactImage(file.mediaType) ? <ImageAttachment key={file.artifactId} file={file} /> : <FileAttachment key={file.artifactId} file={file} />);
}

function FileAttachment({ file }: { file: Attachment }) {
  const { request } = useSession();
  const { lifetime } = useSessionServices();
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  async function open() {
    if (state === "loading") return;
    setState("loading");
    try {
      const uri = await downloadAttachment(request, file, lifetime);
      setState("idle");
      await shareAsync(uri, { mimeType: file.mediaType, dialogTitle: file.name });
    } catch { if (!lifetime.aborted) setState("failed"); }
  }
  return <Pressable accessibilityRole="button" accessibilityLabel={`Open or share ${file.name}, ${formatSize(file.sizeBytes)}`} testID={`file-${file.artifactId}`}
    accessibilityState={{ busy: state === "loading" }} onPress={() => { void open(); }}
    className="min-h-14 flex-row items-center gap-3 rounded-xl border border-border bg-card px-3 py-2 active:opacity-70">
    <Icon name="file" className="text-muted-foreground" />
    <View className="flex-1">
      <Text numberOfLines={1} className="text-foreground">{file.name}</Text>
      <Text className={state === "failed" ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
        {state === "failed" ? "Could not open. Tap to try again." : state === "loading" ? "Downloading…" : formatSize(file.sizeBytes)}
      </Text>
    </View>
    {state === "loading" ? <ActivityIndicator colorClassName="accent-muted-foreground" /> : <Icon name="up" size={18} className="text-muted-foreground" />}
  </Pressable>;
}

function ImageAttachment({ file }: { file: Attachment }) {
  const { request } = useSession();
  const { lifetime } = useSessionServices();
  const [uri, setUri] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [ratio, setRatio] = useState(4 / 3);
  useEffect(() => {
    let shown = true;
    setFailed(false);
    downloadAttachment(request, file, lifetime).then((value) => { if (shown) setUri(value); }, () => { if (shown && !lifetime.aborted) setFailed(true); });
    return () => { shown = false; };
  }, [attempt, file, lifetime, request]);
  const share = () => { if (uri) void shareAsync(uri, { mimeType: file.mediaType, dialogTitle: file.name }).catch(() => undefined); };

  if (failed) return <Pressable accessibilityRole="button" onPress={() => setAttempt((value) => value + 1)}
    className="min-h-14 flex-row items-center gap-3 rounded-xl border border-border bg-card px-3 active:opacity-70">
    <Icon name="refresh" className="text-muted-foreground" />
    <Text className="flex-1 text-destructive">Could not load {file.name}. Tap to try again.</Text>
  </Pressable>;
  return <>
    <Pressable accessibilityRole="imagebutton" accessibilityLabel={`Enlarge ${file.name}`} testID={`image-${file.artifactId}`} disabled={!uri}
      onPress={() => setOpen(true)} style={{ aspectRatio: Math.max(ratio, 0.75) }}
      className="w-full max-w-90 items-center justify-center overflow-hidden rounded-xl border border-border bg-muted">
      {uri ? <Image source={{ uri }} resizeMode="contain" accessible={false} className="size-full"
        onLoad={({ nativeEvent: { source } }) => { if (source.width > 0 && source.height > 0) setRatio(source.width / source.height); }}
        onError={() => setFailed(true)} /> : <ActivityIndicator colorClassName="accent-muted-foreground" />}
    </Pressable>
    <Modal visible={open} animationType="fade" onRequestClose={() => setOpen(false)}>
      <SafeArea className="flex-1 bg-background">
        <View className="flex-row items-center gap-1 px-3 py-2">
          <IconButton icon="close" label="Close image" testID="image-close" onPress={() => setOpen(false)} />
          <Text numberOfLines={1} className="flex-1 text-foreground">{file.name}</Text>
          <IconButton icon="up" label="Share or save" onPress={share} />
        </View>
        {uri && <Image source={{ uri }} resizeMode="contain" accessibilityLabel={file.name} className="w-full flex-1" />}
      </SafeArea>
    </Modal>
  </>;
}
