import type { HostRequest } from "../api/host";
import { deleteAgentKey, saveAgentKey } from "./api";
import { keepsKey, type BotForm } from "./form";

/**
 * Stores the typed key, then saves the form with it. A saved key gets the new value in place. A key that
 * belongs to another origin is never sent to the new one. A key stored as a new secret for a save that
 * fails is deleted again, so a retry does not leave one behind.
 */
export async function saveWithStoredKey<T>(request: HostRequest, saved: BotForm, form: BotForm, keyText: string, suffix: string,
  persist: (ready: BotForm) => Promise<T>): Promise<{ ready: BotForm; result: T }> {
  if (form.kind !== "agui_remote") return { ready: form, result: await persist(form) };
  const kept = keepsKey(saved, form) ? form.secretId : null;
  if (!keyText) {
    const ready = { ...form, secretId: kept };
    return { ready, result: await persist(ready) };
  }
  const name = form.name.replace(/[^A-Za-z0-9 _.-]/g, "").trim().slice(0, 40) || "bot";
  const secretId = await saveAgentKey(request, kept ? { id: kept } : { name: `Remote agent ${name} ${suffix}` }, keyText);
  const ready = { ...form, secretId };
  try {
    return { ready, result: await persist(ready) };
  } catch (cause) {
    if (!kept) await deleteAgentKey(request, secretId).catch(() => {});
    throw cause;
  }
}
