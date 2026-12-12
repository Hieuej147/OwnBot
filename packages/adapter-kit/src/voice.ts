export { VOICE_MAX_TEXT, VOICE_MAX_UPLOAD_BYTES } from "@ownbot/contracts";

export interface VoiceClip {
  bytes: Uint8Array<ArrayBuffer>;
  mimeType: string;
}

export interface VoiceProvider {
  verify(signal: AbortSignal): Promise<VoiceClip>;
  listVoices(): readonly string[];
  transcribe(audio: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<{ text: string }>;
  synthesize(text: string, voice: string, signal: AbortSignal): Promise<VoiceClip>;
}
