import { migrate } from "drizzle-orm/postgres-js/migrator";
import { describe, expect, test } from "vitest";
import { createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";
import { anySecretRecordExists } from "./repos/secrets.ts";
import { getVoiceSettings, removeVoiceSettings, setVoiceSettings, voiceEnabled } from "./repos/voice-settings.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("host voice settings repository", () => {
  test("keeps one configuration, binds the saved credential to its endpoint, and removes it", async () => {
    const scratch = await createScratchDatabase();
    const db = scratch.handle.db;
    try {
      await migrate(db, { migrationsFolder });
      const config = { endpoint: "https://speech.example.test/v1", voice: "alloy", speechModel: "speech", transcriptionModel: "whisper", language: null };
      expect(await voiceEnabled(db)).toBe(false);
      await setVoiceSettings(db, { ...config, ciphertext: "sealed-test-value" });
      expect(await voiceEnabled(db)).toBe(true);
      expect(await anySecretRecordExists(db)).toBe(true);
      await setVoiceSettings(db, { ...config, language: "vi" });
      expect(await getVoiceSettings(db)).toMatchObject({ language: "vi", ciphertext: "sealed-test-value" });
      await setVoiceSettings(db, { ...config, endpoint: "https://other.example.test/v1" });
      expect(await getVoiceSettings(db)).toMatchObject({ ciphertext: null });
      expect(await anySecretRecordExists(db)).toBe(false);
      await setVoiceSettings(db, { ...config, ciphertext: "sealed-test-value" });
      await removeVoiceSettings(db);
      expect(await getVoiceSettings(db)).toBeUndefined();
      expect(await voiceEnabled(db)).toBe(false);
    } finally {
      await scratch.drop();
    }
  });
});
