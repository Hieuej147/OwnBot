import {
  HostDeviceBodySchema, HostDeviceCreatedSchema, HostSessionsResponseSchema, MobileSignInDecisionSchema,
  MobileSignInFlowSchema, MobileSignInReturnSchema, MobileSignInStartSchema,
} from "@ownbot/contracts";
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

export async function mobileSignInRequest(flowId: string) {
  const body = MobileSignInFlowSchema.parse({ flowId });
  return MobileSignInStartSchema.parse(await apiJson("/api/me/devices/sign-in/request", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store",
  }));
}

export async function decideMobileSignIn(flowId: string, decision: "allow" | "cancel") {
  const body = MobileSignInDecisionSchema.parse({ flowId, decision });
  return MobileSignInReturnSchema.parse(await apiJson("/api/me/devices/sign-in/decision", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store",
  }));
}
