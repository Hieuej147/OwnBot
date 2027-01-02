import { isArtifactImage } from "@ownbot/contracts";
import { Image, ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import type { useMobileAttachmentDraft } from "../../lib/files/chat-attachment-drafts";
import { Button } from "../shared/button";
import { Icon } from "../shared/icon";
import { formatSize } from "./attachments";

export function ComposerFiles({ draft, disabled }: { draft: ReturnType<typeof useMobileAttachmentDraft>; disabled: boolean }) {
  return <>
    {draft.files.length > 0 && <ScrollView accessibilityLabel="Files to send" className="max-h-44" keyboardShouldPersistTaps="handled">
      <View className="gap-1">
        {draft.files.map((file) => <View key={file.id} className="flex-row flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-2">
          {isArtifactImage(file.mediaType)
            ? <Image source={{ uri: file.uri }} accessible={false} className="size-10 rounded" />
            : <Icon name="file" className="text-muted-foreground" />}
          <View className="min-w-24 flex-1">
            <Text numberOfLines={1} className="text-foreground">{file.name}</Text>
            <Text className="text-xs text-muted-foreground">{formatSize(file.sizeBytes)}{file.state === "pending"
              ? file.percent !== undefined && file.percent < 100 ? ` · Preparing ${file.percent}%` : " · Uploading…"
              : file.state === "waiting" ? " · Waiting to upload" : null}</Text>
            {file.error && <Text className="text-xs text-destructive">{file.error}</Text>}
          </View>
          {file.state === "failed" && <Button label="Retry" accessibilityLabel={`Retry ${file.name}`} secondary disabled={disabled}
            onPress={() => draft.retry(file.id)} />}
          <Button label="Remove" accessibilityLabel={`Remove ${file.name}`} secondary disabled={disabled} onPress={() => draft.remove(file.id)} />
        </View>)}
      </View>
    </ScrollView>}
    {draft.error && <Text accessibilityRole="alert" className="text-sm text-destructive">{draft.error}</Text>}
    {draft.blocked && <Text accessibilityLiveRegion="polite" className="text-sm text-muted-foreground">{draft.blocked}</Text>}
  </>;
}
