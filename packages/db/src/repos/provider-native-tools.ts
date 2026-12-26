import { eq } from "drizzle-orm";
import { defaultProviderNativeToolMode, type ProviderId, type ProviderNativeToolMode } from "@ownbot/contracts";
import type { Db } from "../client.ts";
import { providerNativeToolSettings } from "../schema.ts";

export async function listProviderNativeToolModes(db: Db): Promise<Partial<Record<ProviderId, ProviderNativeToolMode>>> {
  const rows = await db.select().from(providerNativeToolSettings);
  return Object.fromEntries(rows.map(({ provider, mode }) => [provider, mode]));
}

export async function getProviderNativeToolMode(db: Db, provider: ProviderId): Promise<ProviderNativeToolMode> {
  const [row] = await db.select().from(providerNativeToolSettings).where(eq(providerNativeToolSettings.provider, provider));
  return row?.mode ?? defaultProviderNativeToolMode(provider);
}

export async function setProviderNativeToolMode(db: Db, provider: ProviderId, mode: ProviderNativeToolMode): Promise<void> {
  await db.insert(providerNativeToolSettings).values({ provider, mode }).onConflictDoUpdate({
    target: providerNativeToolSettings.provider,
    set: { mode },
  });
}
