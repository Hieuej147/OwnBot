import { PERSONAL_PROVIDER_ANSWER_BODY_MAX_BYTES, PersonalProviderExecutorCommandSchema, PersonalProviderHomeSchema } from "../../../packages/contracts/src/personal-providers.ts";
import type { PersonalProviderLogin } from "./personal-provider-login.ts";
// Adapted from Rakazo (infra/sandboxes/supervisor/src/routes.ts), Apache-2.0. Modified by OwnBot contributors.
import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { PROMETHEUS_CONTENT_TYPE } from "../../../packages/contracts/src/prometheus.ts";
import { logEvent } from "../../../packages/contracts/src/logging/logger.ts";
import type { SupervisorLogEvent } from "../../../packages/contracts/src/logging/types.ts";
import { bodyLimit } from "hono/body-limit";
import { EnsureRequestSchema, SUPERVISOR_BODY_MAX_BYTES, SUPERVISOR_ENSURE_MAX_BYTES, StopRequestSchema, SupervisorJobRequestSchema, WORKSPACE_OPERATION_TIMEOUT_MS, WorkspaceRequestSchema } from "../../../packages/contracts/src/sandbox.ts";
import { verifySupervisorRequest } from "../../../packages/contracts/src/sandbox-supervisor.node.ts";
import { type ComputerService, SupervisorError } from "./computers.ts";
import { ProviderCommandSchema, ProviderIdSchema, ProviderUpdatePreferenceSchema, ProviderUsageReportSchema } from "../../../packages/contracts/src/index.ts";
import { ProviderRefusal, type ProviderService } from "./providers.ts";
import type { createMemberWebVisits } from "./member-web-visits.ts";
import type { SupervisorScreens } from "./screens.ts";
import { DESKTOP_ROUTES, DesktopEnvelopeSchema, desktopRoute } from "../../../packages/contracts/src/sandbox-desktop.ts";
import { SealedTeachInputSchema, TEACH_PROTECTED_INPUT_BYTES } from "../../../packages/contracts/src/teach-task.ts";

const STATUS = { invalid_request: 400, unauthorized: 401, not_found: 404, conflict: 409, busy: 409, too_large: 413, insufficient_space: 507, backup_failed: 503, unavailable: 503, egress_firewall_required: 503, skills_snapshot_invalid: 503, provider_config_invalid: 503, provider_not_installed: 503, provider_pin_not_installed: 503, provider_private_only: 409, failed: 500 } as const;
type Code = keyof typeof STATUS;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The supervisor's lifecycle routes on loopback: GET /health (open, one boolean),
 * POST /computers/:botId/{ensure,stop,reset} and GET /computers, each private route behind
 * `Authorization: Bearer <SUPERVISOR_TOKEN>` (constant time). Bodies are the strict trusted
 * envelopes of contracts (no Docker option, image, mount, env or name), at most
 * SUPERVISOR_BODY_MAX_BYTES. The screen, terminal and workspace file routes use scoped capabilities.
 */
export function createSupervisorApp(options: { token: string; computers: ComputerService; healthy: () => Promise<boolean>; metrics?: () => Promise<string>; providers?: ProviderService; personalProviders?: PersonalProviderLogin; screens?: SupervisorScreens; memberWebVisits?: Pick<ReturnType<typeof createMemberWebVisits>, "list">; log?: (event: SupervisorLogEvent) => void }) {
  const app = new Hono();
  const log = options.log ?? logEvent;
  const fail = (code: Code) => new Response(JSON.stringify({ error: code }), { status: STATUS[code], headers: { "content-type": "application/json" } });

  app.get("/health", async (c) => c.json({ ready: await options.healthy().catch(() => false) }));

  const metrics = options.metrics;
  if (metrics) app.get("/metrics", async (c) => {
    if (!/^127\.0\.0\.1(?::\d+)?$/.test(c.req.header("host") ?? "")) return c.notFound();
    let timeout: NodeJS.Timeout | undefined;
    try {
      const body = await Promise.race([metrics(), new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("Metrics timed out")), 2_000);
      })]);
      return c.body(body, 200, { "content-type": PROMETHEUS_CONTENT_TYPE, "cache-control": "no-store" });
    } catch {
      logEvent({ event: "metrics.failed", role: "supervisor", reason: "collect" });
      return c.body(null, 503);
    } finally {
      clearTimeout(timeout);
    }
  });

  if (options.screens) {
    const screens = options.screens;
    app.get("/computers/:botId/screen", async (c) => {
      return await screens.asset(c.req.param("botId"), c.req.header("authorization"), c.req.query("asset") ?? "", c.req.raw.signal) ?? fail("not_found");
    });
    app.post("/computers/:botId/screenshot", async (c) =>
      await screens.screenshot(c.req.param("botId"), c.req.header("authorization"), c.req.raw.signal) ?? fail("not_found"));
    app.post("/computers/:botId/screen-mode", async (c) => {
      const result = await screens.mode(c.req.param("botId"), c.req.header("authorization"));
      return result ? c.json(result, 200, { "cache-control": "no-store" }) : fail("not_found");
    });
    app.post("/computers/:botId/teach", async (c) => {
      const result = await screens.teach(c.req.param("botId"), c.req.header("authorization"));
      return result ? c.json(result, 200, { "cache-control": "no-store" }) : fail("not_found");
    });
    app.post("/computers/:botId/teach/protected-input", bodyLimit({ maxSize: TEACH_PROTECTED_INPUT_BYTES }), async (c) => {
      const body = SealedTeachInputSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return fail("invalid_request");
      const result = await screens.protectedTeachInput(c.req.param("botId"), c.req.header("authorization"), body.data.sealed);
      return result ? c.json(result, 200, { "cache-control": "no-store" }) : fail("not_found");
    });
    app.post("/screen-takeovers", async (c) => {
      const result = await screens.pending(c.req.header("authorization"));
      return result ? c.json(result, 200, { "cache-control": "no-store" }) : fail("not_found");
    });
    for (const operation of ["list", "download"] as const) {
      app.get(`/computers/:botId/files/${operation}`, async (c) =>
        await screens.files(c.req.param("botId"), c.req.header("authorization"), operation, c.req.query("path") ?? "", c.req.raw.signal)
          ?? fail("not_found"));
    }
    app.post("/computers/:botId/files/upload", async (c) =>
      await screens.upload(c.req.param("botId"), c.req.query("path") ?? "", c.req.raw) ?? fail("not_found"));
  }

  app.use("/computers/*", async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    if (!header.startsWith("Bearer ") || !sameSecret(header.slice(7), options.token)) return fail("unauthorized");
    await next();
  });
  app.use("/computers", async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    if (!header.startsWith("Bearer ") || !sameSecret(header.slice(7), options.token)) return fail("unauthorized");
    await next();
  });
  app.get("/computers/member-web-visits/:userId", async (c) => {
    const userId = c.req.param("userId");
    if (!UUID.test(userId)) return fail("not_found");
    if (!options.memberWebVisits) return fail("unavailable");
    try {
      return c.json({ visits: await options.memberWebVisits.list(userId) }, 200, { "cache-control": "no-store" });
    } catch {
      log({ event: "supervisor.member_web_visits_failed" });
      return fail("unavailable");
    }
  });

  const limits = {
    ensure: bodyLimit({ maxSize: SUPERVISOR_ENSURE_MAX_BYTES, onError: () => fail("invalid_request") }),
    other: bodyLimit({ maxSize: SUPERVISOR_BODY_MAX_BYTES, onError: () => fail("invalid_request") }),
  };
  app.use("/computers/*", (c, next) => limits[c.req.path.endsWith("/ensure") ? "ensure" : "other"](c, next));

  for (const route of ["workspace", "job"] as const) {
    app.post(`/computers/:botId/${route}`, async (c) => {
      const botId = c.req.param("botId");
      if (!UUID.test(botId)) return fail("not_found");
      const raw = await c.req.text();
      if (!verifySupervisorRequest(options.token, c.req.path, raw, c.req.header("x-ownbot-signature"))) return fail("unauthorized");
      let body: unknown;
      try { body = JSON.parse(raw); } catch { return fail("invalid_request"); }
      try {
        if (route === "job") {
          const parsed = SupervisorJobRequestSchema.safeParse(body);
          if (!parsed.success) return fail("invalid_request");
          const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10_000)]);
          return await options.computers.job?.(botId, parsed.data, signal) ?? fail("unavailable");
        }
        const parsed = WorkspaceRequestSchema.safeParse(body);
        if (!parsed.success) return fail("invalid_request");
        const { action } = parsed.data.operation;
        const signal = action === "list" || action === "preview" || action === "revisions"
          ? AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(WORKSPACE_OPERATION_TIMEOUT_MS - 5_000)]) : c.req.raw.signal;
        const result = await options.computers.workspace?.(botId, parsed.data, signal);
        if (result === undefined) return fail("unavailable");
        if (result instanceof Uint8Array) return new Response(new Uint8Array(result), { headers: {
          "content-type": "application/octet-stream", "content-length": String(result.byteLength), "cache-control": "no-store",
        } });
        return c.json(result, 200, { "cache-control": "no-store" });
      } catch (error) {
        const code = error instanceof SupervisorError ? error.code : "failed";
        log({ event: "supervisor.request_failed", action: route, botId, code, errorName: error instanceof Error ? error.name : typeof error });
        return fail(code);
      }
    });
  }

  const screens = options.screens;
  if (screens) {
    for (const route of DESKTOP_ROUTES) {
      app.post(`/computers/:botId/${route}`, async (c) => {
        const botId = c.req.param("botId");
        if (!UUID.test(botId)) return fail("not_found");
        const envelope = DesktopEnvelopeSchema.safeParse(await c.req.json().catch(() => null));
        if (!envelope.success || desktopRoute(envelope.data.operation) !== route) return fail("invalid_request");
        return await screens.operation(botId, envelope.data, c.req.raw.signal) ?? fail("not_found");
      });
    }
  }

  const verb = (action: "ensure" | "stop" | "reset") =>
    app.post(`/computers/:botId/${action}`, async (c) => {
      const botId = c.req.param("botId").toLowerCase();
      if (!UUID.test(botId)) return fail("not_found");
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return fail("invalid_request");
      }
      const ensure = action === "ensure" ? EnsureRequestSchema.safeParse(body) : null;
      const stop = action === "ensure" ? null : StopRequestSchema.safeParse(body);
      if (ensure?.success === false || stop?.success === false) return fail("invalid_request");
      try {
        if (ensure?.success) return c.json(await options.computers.ensure(botId, ensure.data));
        // Reset: the computer of this generation goes (processes, container, proxy, networks); the
        // workspace stays and the caller's next ensure is a new generation.
        if (stop?.success) await options.computers.stop(botId, stop.data);
        return c.json({ stopped: true });
      } catch (error) {
        const code = error instanceof SupervisorError ? error.code : "failed";
        // The refusal reason, so an operator can see why a computer did not start: never a token or key.
        log({ event: "supervisor.request_failed", action, botId, code, errorName: error instanceof Error ? error.name : typeof error });
        return fail(code);
      }
    });
  verb("ensure");
  verb("stop");
  verb("reset");

  app.get("/computers", async () => {
    try {
      return new Response(JSON.stringify({ computers: await options.computers.list() }), { headers: { "content-type": "application/json" } });
    } catch (error) {
      return fail(error instanceof SupervisorError ? error.code : "failed");
    }
  });

  app.get("/computers/teams", async (c) => {
    try {
      return c.json({ teams: await options.computers.listTeams() });
    } catch (error) {
      return fail(error instanceof SupervisorError ? error.code : "failed");
    }
  });

  if (options.providers) {
    const providers = options.providers;
    app.use("/providers/*", async (c, next) => {
      const header = c.req.header("authorization") ?? "";
      if (!header.startsWith("Bearer ") || !sameSecret(header.slice(7), options.token)) return fail("unauthorized");
      await next();
    });
    app.use("/providers/*", bodyLimit({ maxSize: PERSONAL_PROVIDER_ANSWER_BODY_MAX_BYTES, onError: () => fail("invalid_request") }));
    app.get("/providers", async (c) => {
      c.header("Cache-Control", "no-store");
      return c.json(await providers.list());
    });
    app.patch("/providers/preferences", async (c) => {
      const preferences = ProviderUpdatePreferenceSchema.safeParse(await c.req.json().catch(() => null));
      if (!preferences.success) return fail("invalid_request");
      return c.json(providers.configureUpdates(preferences.data.checkForCliUpdates));
    });
    if (options.personalProviders) {
      const personal = options.personalProviders;
      app.get("/providers/personal", async (c) => {
        c.header("Cache-Control", "no-store");
        return c.json(await personal.available());
      });
      app.post("/providers/personal/:id/models", async (c) => {
        c.header("Cache-Control", "no-store");
        const provider = ProviderIdSchema.safeParse(c.req.param("id"));
        const home = PersonalProviderHomeSchema.safeParse(await c.req.json().catch(() => null));
        if (!provider.success || !home.success) return fail("not_found");
        return c.json(await personal.models(provider.data, home.data));
      });
      app.post("/providers/personal/:id/usage", async (c) => {
        c.header("Cache-Control", "no-store");
        const provider = ProviderIdSchema.safeParse(c.req.param("id"));
        const body = await c.req.json().catch(() => null);
        const home = PersonalProviderHomeSchema.safeParse(body?.home);
        if (!provider.success || !home.success) return fail("not_found");
        const report = ProviderUsageReportSchema.safeParse(body?.report);
        if (!report.success) return fail("invalid_request");
        await personal.recordUsage(provider.data, home.data, report.data);
        return c.body(null, 204);
      });
      app.post("/providers/personal/:id/usage/read", async (c) => {
        c.header("Cache-Control", "no-store");
        const provider = ProviderIdSchema.safeParse(c.req.param("id"));
        const home = PersonalProviderHomeSchema.safeParse(await c.req.json().catch(() => null));
        if (!provider.success || !home.success) return fail("not_found");
        return c.json({ windows: personal.usage(provider.data, home.data) });
      });
      app.post("/providers/personal/:id", async (c) => {
        c.header("Cache-Control", "no-store");
        const provider = ProviderIdSchema.safeParse(c.req.param("id"));
        if (!provider.success) return fail("not_found");
        const command = PersonalProviderExecutorCommandSchema.safeParse(await c.req.json().catch(() => null));
        if (!command.success) return fail("invalid_request");
        return c.json(await personal.execute(provider.data, command.data));
      });
    }
    app.get("/providers/claude/offline/models", async (c) => {
      c.header("Cache-Control", "no-store");
      return c.json(await providers.models("claude", true));
    });
    app.get("/providers/:id/models", async (c) => {
      const id = ProviderIdSchema.safeParse(c.req.param("id"));
      if (!id.success) return fail("not_found");
      c.header("Cache-Control", "no-store");
      return c.json(await providers.models(id.data));
    });
    app.post("/providers/:id/usage", async (c) => {
      const id = ProviderIdSchema.safeParse(c.req.param("id"));
      if (!id.success) return fail("not_found");
      const body = ProviderUsageReportSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return fail("invalid_request");
      providers.recordUsage(id.data, body.data);
      return c.body(null, 204);
    });
    app.post("/providers/:id", async (c) => {
      const id = ProviderIdSchema.safeParse(c.req.param("id"));
      if (!id.success) return fail("not_found");
      const body = ProviderCommandSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return fail("invalid_request");
      c.header("Cache-Control", "no-store");
      const command = body.data;
      if (command.action !== "install" && command.action !== "update" && command.action !== "rollback") {
        return c.json(await providers.command(id.data, command));
      }
      const event = `provider.${command.action}` as const;
      log({ event, provider: id.data, outcome: "requested" });
      const result = await providers.command(id.data, command);
      log({ event, provider: id.data, version: result.version,
        outcome: result.version === command.version ? "completed" : "failed", stage: result.installTask?.stage });
      return c.json(result);
    });
  }

  app.notFound(() => fail("not_found"));
  app.onError((error) => fail(error instanceof ProviderRefusal ? error.code : "failed"));
  return app;
}
