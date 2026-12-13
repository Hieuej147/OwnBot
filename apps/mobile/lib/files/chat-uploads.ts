import { AttachmentSchema, ChatUploadConfigSchema, type Attachment } from "@ownbot/contracts";
import { chatUploadConfigPath, chatUploadHeaders, chatUploadPath } from "@ownbot/client-core";
import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import type { HostRequest } from "../api/host";
import { hostEmpty, hostJson } from "../api/json";

export type FileSource = "photos" | "camera" | "documents";
export type PickedChatFile = { uri: string; name: string; sizeBytes: number };

export async function pickChatFiles(source: FileSource): Promise<PickedChatFile[]> {
  if (source === "documents") {
    const result = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
    return (result.assets ?? []).map(({ uri, name, size }) => ({ uri, name, sizeBytes: size ?? new File(uri).size }));
  }
  if (source === "camera" && !(await ImagePicker.requestCameraPermissionsAsync()).granted) {
    throw new Error("Allow camera access to take a photo.");
  }
  const result = source === "camera"
    ? await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 1 })
    : await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"], allowsMultipleSelection: true, quality: 1,
        preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Current,
      });
  return (result.assets ?? []).map(({ uri, fileName, fileSize }) => {
    const file = new File(uri);
    return { uri, name: fileName || file.name, sizeBytes: fileSize ?? file.size };
  });
}

export function readChatUploadConfig(request: HostRequest, signal: AbortSignal) {
  return hostJson(request, chatUploadConfigPath, ChatUploadConfigSchema, { signal });
}

export function discardChatUpload(request: HostRequest, botId: string, uploadId: string, signal: AbortSignal) {
  return hostEmpty(request, chatUploadPath(botId, uploadId), { method: "DELETE", signal });
}

export async function uploadChatFile(request: HostRequest, botId: string, uploadId: string,
  file: PickedChatFile & { mediaType: Attachment["mediaType"] }, signal: AbortSignal, progress: (read: number) => void) {
  signal.throwIfAborted();
  const reader = new File(file.uri).stream().getReader();
  let bytes = 0;
  const stopReading = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", stopReading, { once: true });
  // Expo fetch prepares the request body before it starts the native transfer.
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        controller.close();
        progress(100);
      } else {
        bytes += value.byteLength;
        if (bytes > file.sizeBytes) throw new Error("The picked file changed.");
        if (file.sizeBytes > 0) progress(Math.min(99, Math.round(bytes / file.sizeBytes * 100)));
        controller.enqueue(value);
      }
    },
    cancel: () => reader.cancel(),
  });
  try {
    return await hostJson(request, chatUploadPath(botId, uploadId), AttachmentSchema, {
      method: "PUT", headers: chatUploadHeaders(file), body, signal,
    });
  } finally {
    signal.removeEventListener("abort", stopReading);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
