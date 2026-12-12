import { eq, sql } from "drizzle-orm";
import type { Db } from "../client.ts";
import { voiceSettings } from "../schema.ts";

export type VoiceSettingsRow = Omit<typeof voiceSettings.$inferSelect, "id">;

export async function getVoiceSettings(db: Db): Promise<VoiceSettingsRow | undefined> {
  const [row] = await db.select().from(voiceSettings).where(eq(voiceSettings.id, true));
  return row;
}

export async function voiceEnabled(db: Db): Promise<boolean> {
  const [row] = await db.select({ id: voiceSettings.id }).from(voiceSettings).where(eq(voiceSettings.id, true));
  return row !== undefined;
}

export async function setVoiceSettings(db: Db, input: Omit<VoiceSettingsRow, "ciphertext"> & { ciphertext?: string | null }): Promise<VoiceSettingsRow> {
  const { ciphertext, ...config } = input;
  const [row] = await db.insert(voiceSettings).values({ id: true, ...config, ciphertext: ciphertext ?? null })
    .onConflictDoUpdate({
      target: voiceSettings.id,
      // Compare against the row at write time, including changes made on another server.
      set: { ...config, ciphertext: ciphertext === undefined
        ? sql`case when ${voiceSettings.endpoint} = excluded.endpoint then ${voiceSettings.ciphertext} end` : ciphertext },
    }).returning();
  return row!;
}

export async function removeVoiceSettings(db: Db): Promise<void> {
  await db.delete(voiceSettings).where(eq(voiceSettings.id, true));
}
