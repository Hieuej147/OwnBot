import { listBindings, listDeliveries, listMessaging } from "../../api/messaging";
export { allowBinding, configureMessaging, deleteBindingMemory, listBindingMemories, messagingUrl, revokeBinding, revokeMessaging } from "../../api/messaging";

export async function loadMessagingSettings(botId: string) {
  const [metadata, bindings, deliveries] = await Promise.all([listMessaging(botId), listBindings(botId), listDeliveries(botId)]);
  return { metadata, bindings, deliveries };
}
