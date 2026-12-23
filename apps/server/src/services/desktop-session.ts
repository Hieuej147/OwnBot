import { consumeDesktopSessionCode, issueDesktopSessionCode, type Db } from "@ownbot/db";
import type { AppAuth } from "../auth/app-auth.ts";

export function createDesktopSessionService(db: Db, auth: AppAuth, enabled: boolean, now = () => new Date()) {
  return {
    issue: (userId: string, deviceId: string) => issueDesktopSessionCode(db, userId, deviceId, now()),
    async redeem(code: string, headers: Headers): Promise<Response | undefined> {
      if (!enabled || auth.mode !== "providers") return;
      const binding = await consumeDesktopSessionCode(db, code, now());
      if (!binding) return;
      const result = await auth.auth.api.createDesktopSession({ body: binding, headers, asResponse: true });
      if (result.ok && result.headers.has("Set-Cookie")) return result;
    },
  };
}

export type DesktopSessionService = ReturnType<typeof createDesktopSessionService>;
