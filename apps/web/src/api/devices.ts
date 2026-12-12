import { HostDeviceBodySchema, HostDeviceCreatedSchema, HostSessionsResponseSchema } from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

export async function listDevices() {
  return HostSessionsResponseSchema.parse(await apiJson("/api/me/devices")).sessions;
}

export async function createDevice(name: string) {
  const body = HostDeviceBodySchema.parse({ name });
  return HostDeviceCreatedSchema.parse(await apiJson("/api/me/devices", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store",
  }));
}

export async function revokeDevice(id: string): Promise<void> {
  await apiNoContent(`/api/me/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
}
