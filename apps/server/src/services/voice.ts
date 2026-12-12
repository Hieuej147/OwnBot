import { checkVoiceEndpoint, createOpenAiVoiceProvider, voiceKeyCipher } from "@ownbot/adapters";
import { VOICE_MAX_RECORDING_MS, VOICE_SAMPLE_RATE, type VoiceSettingsBody, type VoiceSettingsResponse } from "@ownbot/contracts";
import { countReadyWorkers, getAccessibleBot, getThreadForUser, getVoiceSettings, removeVoiceSettings, setVoiceSettings, voiceEnabled, type Db, type VoiceSettingsRow } from "@ownbot/db";
export class VoiceError extends Error {
  constructor(readonly code: "not_found" | "voice_disabled" | "invalid_voice_audio" | "body_too_large") { super(code); }
}

function publicSettings(row: VoiceSettingsRow | undefined): VoiceSettingsResponse {
  if (!row) return { config: null };
  const { endpoint, transcriptionModel, speechModel, voice, language, ciphertext } = row;
  return { config: { endpoint, transcriptionModel, speechModel, voice, language, hasKey: ciphertext !== null } };
}

/** Voice uploads use a fixed PCM format so sample count and byte length give a verifiable duration. */
export function voiceAudioDuration(audio: Uint8Array): number {
  const headerSize = 44;
  if (audio.byteLength <= headerSize || (audio.byteLength - headerSize) % 2 !== 0) throw new VoiceError("invalid_voice_audio");
  const wav = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  const isPcmWav = wav.getUint32(0) === 0x52494646 && wav.getUint32(4, true) === audio.byteLength - 8 &&
    wav.getUint32(8) === 0x57415645 && wav.getUint32(12) === 0x666d7420 && wav.getUint32(16, true) === 16 &&
    wav.getUint16(20, true) === 1 && wav.getUint16(22, true) === 1 && wav.getUint32(24, true) === VOICE_SAMPLE_RATE &&
    wav.getUint32(28, true) === 2 * VOICE_SAMPLE_RATE && wav.getUint16(32, true) === 2 && wav.getUint16(34, true) === 16 &&
    wav.getUint32(36) === 0x64617461 && wav.getUint32(40, true) === audio.byteLength - headerSize;
  if (!isPcmWav) throw new VoiceError("invalid_voice_audio");
  const duration = (audio.byteLength - headerSize) * 1000 / (VOICE_SAMPLE_RATE * 2);
  if (duration > VOICE_MAX_RECORDING_MS) throw new VoiceError("body_too_large");
  return duration;
}

export function createVoiceService({ db, privateOrigins, encryptionKey }: {
  db: Db;
  privateOrigins: ReadonlySet<string>;
  encryptionKey: string | undefined;
}) {
  const cipher = voiceKeyCipher(encryptionKey);
  const loadKey = (row: VoiceSettingsRow) => row.ciphertext ? cipher.open(row.endpoint, row.ciphertext) : undefined;
  return {
    async status() {
      const enabled = await voiceEnabled(db);
      return enabled ? { enabled, workerReady: (await countReadyWorkers(db)) > 0 } : { enabled };
    },
    async settings() { return publicSettings(await getVoiceSettings(db)); },
    async save({ key, ...config }: VoiceSettingsBody) {
      const endpoint = checkVoiceEndpoint(config.endpoint, privateOrigins);
      const ciphertext = typeof key === "string" ? await cipher.seal(endpoint, key) : key;
      return publicSettings(await setVoiceSettings(db, { ...config, endpoint, language: config.language ?? null, ciphertext }));
    },
    async remove() { await removeVoiceSettings(db); },
    async test({ key, ...config }: VoiceSettingsBody, signal: AbortSignal) {
      const endpoint = checkVoiceEndpoint(config.endpoint, privateOrigins);
      const row = key === undefined ? await getVoiceSettings(db) : undefined;
      const credential = row?.endpoint === endpoint ? await loadKey(row) : key ?? undefined;
      return createOpenAiVoiceProvider({ ...config, endpoint, language: config.language ?? null }, { key: credential, privateOrigins }).verify(signal);
    },
    async forBot(userId: string, botId: string, threadId?: string) {
      const bot = await getAccessibleBot(db, { userId, botId });
      if (!bot || bot.archivedAt) throw new VoiceError("not_found");
      if (threadId) {
        const thread = await getThreadForUser(db, { userId, threadId });
        if (thread?.botId !== bot.id || thread.archivedAt) throw new VoiceError("not_found");
      }
      const row = await getVoiceSettings(db);
      if (!row) throw new VoiceError("voice_disabled");
      const provider = createOpenAiVoiceProvider(row, { key: await loadKey(row), privateOrigins });
      return { provider, voice: bot.voice ?? row.voice };
    },
  };
}

export type VoiceService = ReturnType<typeof createVoiceService>;
