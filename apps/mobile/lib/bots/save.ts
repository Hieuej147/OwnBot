import type { HostRequest } from "../api/host";
import { saveAgentKey } from "./api";
import { keepsKey, type BotForm } from "./form";

/**
 * The form to save once its typed key is stored. A saved key gets the new value in place. A key that
 * belongs to another origin is never sent to the new one.
 */
export async function withStoredKey(request: HostRequest, saved: BotForm, form: BotForm, keyText: string, suffix: string): Promise<BotForm> {
  if (form.kind !== "agui_remote") return form;
  const kept = keepsKey(saved, form) ? form.secretId : null;
  if (!keyText) return { ...form, secretId: kept };
  const name = form.name.replace(/[^A-Za-z0-9 _.-]/g, "").trim().slice(0, 40) || "bot";
  return { ...form, secretId: await saveAgentKey(request, kept ? { id: kept } : { name: `Remote agent ${name} ${suffix}` }, keyText) };
}
