import { DesktopSessionCodeSchema } from "@ownbot/contracts";
import { Hono, type MiddlewareHandler } from "hono";
import { CLIENT_IP_HEADER } from "../http/client-ip.ts";
import type { CheckRequestBudget } from "../http/request-limits.ts";
import { logEvent } from "../logging/context.ts";
import type { DesktopSessionService } from "../services/desktop-session.ts";

const noStore: MiddlewareHandler = async (c, next) => {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  await next();
};

export function publicDesktopSessionRoutes(service: DesktopSessionService, checkBudget: CheckRequestBudget) {
  const app = new Hono();
  // Include authentication errors from the protected code-issuance route.
  app.use("/me/devices/web-session", noStore);
  app.get("/desktop-session", noStore, async (c) => {
    // Hono dispatches HEAD through the GET handler. Only a GET may consume a code.
    if (c.req.method !== "GET") return c.body(null, 405, { Allow: "GET" });
    checkBudget(c);
    try {
      const codes = c.req.queries("code") ?? [];
      const parsed = DesktopSessionCodeSchema.safeParse({ code: codes.length === 1 ? codes[0] : undefined });
      if (parsed.success) {
        // Pass browser metadata to the session adapter without forwarding the request URL or cookies.
        const headers = new Headers();
        const userAgent = c.req.header("user-agent");
        const ip = c.get("clientIp");
        if (userAgent) headers.set("user-agent", userAgent);
        if (ip) headers.set(CLIENT_IP_HEADER, ip);
        const session = await service.redeem(parsed.data.code, headers);
        if (session) {
          for (const cookie of session.headers.getSetCookie()) c.header("Set-Cookie", cookie, { append: true });
          return c.redirect("/", 303);
        }
      }
    } catch (error) {
      logEvent({ event: "auth.desktop_session_failed", error });
    }
    return c.redirect("/api/desktop-session/expired", 303);
  });
  app.get("/desktop-session/expired", noStore, (c) => c.text("Sign-in link expired", 410));
  return app;
}
