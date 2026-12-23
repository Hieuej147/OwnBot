import { UserComputerCommandPreferenceSchema, UserComputerGrantSchema, UserComputerListSchema } from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

export async function listUserComputers() {
  return UserComputerListSchema.parse(await apiJson("/api/me/computers")).computers;
}

export async function removeUserComputer(id: string) {
  await apiNoContent(`/api/me/computers/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function userComputerGrant(botId: string, enabled?: boolean) {
  const path = `/api/bots/${encodeURIComponent(botId)}/user-computer-grant`;
  return UserComputerGrantSchema.parse(await apiJson(path, enabled === undefined ? undefined : {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(UserComputerGrantSchema.parse({ enabled })),
  }));
}

export async function setUserComputerCommandPreference(botId: string, runWithoutAsking: boolean) {
  const path = `/api/bots/${encodeURIComponent(botId)}/user-computer-grant/commands`;
  return UserComputerGrantSchema.parse(await apiJson(path, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(UserComputerCommandPreferenceSchema.parse({ runWithoutAsking })),
  }));
}
