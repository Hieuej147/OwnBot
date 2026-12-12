import { afterEach, expect, test, vi } from "vitest";
import * as db from "@ownbot/db";
import { createVoiceService, voiceAudioDuration } from "./voice.ts";

afterEach(() => vi.restoreAllMocks());

test("seals the supplied key and never includes the key or cipher in settings responses", async () => {
  const ciphertext = "sealed-value-from-database";
  const config = { endpoint: "https://speech.example.test/v1", speechModel: "speech", transcriptionModel: "whisper", voice: "alloy", language: "vi" };
  const get = vi.spyOn(db, "getVoiceSettings").mockResolvedValue({ ...config, ciphertext });
  const save = vi.spyOn(db, "setVoiceSettings").mockImplementation(async (_db, input) => ({ ...input, ciphertext }));
  const service = createVoiceService({ db: {} as db.Db, privateOrigins: new Set(), encryptionKey: "test-encryption-key-which-is-long-enough" });
  const secret = "voice-secret-value";
  expect(await service.save({ ...config, key: secret })).toEqual({ config: { ...config, hasKey: true } });
  const sealed = save.mock.calls[0]?.[1]?.ciphertext;
  expect(sealed).toMatch(/^v2:/);
  expect(sealed).not.toContain(secret);
  expect(await service.settings()).toEqual({ config: { ...config, hasKey: true } });
  get.mockResolvedValueOnce(undefined);
  expect(await service.settings()).toEqual({ config: null });
});

test("rejects an invalid or empty WAV before relying on the declared sample rate", () => {
  for (const bytes of [new Uint8Array(0), new Uint8Array(44), new Uint8Array(60)]) {
    expect(() => voiceAudioDuration(bytes)).toThrow("invalid_voice_audio");
  }
});
