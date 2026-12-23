// Adapted from Rakazo (infra/sandboxes/supervisor/src/screens.ts), Apache-2.0. Modified by OwnBot contributors.
import type { IncomingMessage } from "node:http";
import { isIPv4 } from "node:net";
import type { Duplex } from "node:stream";
import { isScreenAsset } from "../../../packages/contracts/src/sandbox-screen.ts";
import { SANDBOX_IDLE_MS } from "../../../packages/contracts/src/sandbox-settings.ts";
import { OWNER_UPLOAD_SIZE_HEADER, OwnerFilePathSchema, OwnerUploadPathSchema, TERMINAL_SESSION_MS, ownerUploadSize } from "../../../packages/contracts/src/sandbox-owner.ts";
import { desktopKey, openTeachInput, sealTeachInput, verifyDesktopOperation } from "../../../packages/contracts/src/sandbox-desktop.node.ts";
import { computerOwnerKey } from "../../../packages/contracts/src/sandbox-supervisor.node.ts";
import { DESKTOP_TIMEOUT_MS, TAKEOVER_TIMEOUT_MS, desktopRoute, type DesktopEnvelope } from "../../../packages/contracts/src/sandbox-desktop.ts";
import { relayScreenSocket, screenAsset } from "../../../packages/contracts/src/screen-relay.node.ts";
import { ownerFilePathHash, type ScreenTargetClaims, verifyScreenToken } from "../../../packages/contracts/src/screen-token.node.ts";
import { CaptureReplySchema, TeachProtectedInputResultSchema, TEACH_DURATION_MS, type CaptureCommand, type CaptureReply, type TeachProtectedInputResult } from "../../../packages/contracts/src/teach-task.ts";
import { attachDesktop, desktopAttached, startDesktop, type DesktopAttach, type DesktopProbe } from "./desktop-start.ts";
import type { DockerEngine } from "./engine.ts";
import { logEvent } from "../../../packages/contracts/src/logging/logger.ts";
import { COMPUTER_PORT, LABEL, computerToken, labelsMatch, ownerLabels, resourceNames, type SupervisorConfig } from "./spec.ts";

export function createSupervisorScreens(config: SupervisorConfig, engine: DockerEngine, key: string | undefined, now = Date.now, isClosing: (botId: string, generation: number, ownerKey: string) => boolean = () => false,
  desktop: { probe?: DesktopProbe; attach?: DesktopAttach } = {}) {
  const idleMs = config.idleMs ?? SANDBOX_IDLE_MS;
  const probe = desktop.probe ?? desktopAttached;
  const attach = desktop.attach ?? attachDesktop;
  const controls = new Map<string, {
    sessionId: string; generation: number; instance: string; abort: AbortController; expiresAt: number; timer?: ReturnType<typeof setTimeout>;
    teaching?: { id: string; expiresAt: number; cancel: () => void; protectedRequests: Set<string> };
  }>();
  const terminals = new Map<string, Set<Duplex>>();
  const recentActivity = new Map<string, { until: number; timer: ReturnType<typeof setTimeout> }>();
  const activityKey = (ownerKey: string, generation: number) => `${ownerKey}:${generation}`;
  function rememberActivity(ownerKey: string, generation: number) {
    const key = activityKey(ownerKey, generation);
    clearTimeout(recentActivity.get(key)?.timer);
    const timer = setTimeout(() => recentActivity.delete(key), idleMs);
    timer.unref();
    recentActivity.set(key, { until: now() + idleMs, timer });
  }
  const operating = new Map<string, { generation: number; instance: string; abort: AbortController }>();
  const takeovers = new Map<string, {
    id: string; userId: string; botId: string; generation: number; instance: string; ownerKey: string; expiresAt: number;
    settle: (result: "done" | "skipped" | "expired") => void;
  }>();

  const readClaim = (authorization: string | undefined) => {
    if (!key || !authorization?.startsWith("Bearer ")) return null;
    return verifyScreenToken(key, authorization.slice(7), now());
  };
  const ownerKeyFor = (userId: string, botId: string) =>
    computerOwnerKey(config.deployment, userId, botId);
  const authorize = (botId: string, authorization: string | undefined) => {
    const claim = readClaim(authorization);
    return claim && claim.purpose !== "takeover-list" && claim.botId === botId && claim.ownerKey === ownerKeyFor(claim.userId, botId) ? claim : null;
  };
  const target = async (claim: Pick<ScreenTargetClaims, "botId" | "ownerKey" | "generation" | "expiresAt"> & { instance?: string }) => {
    const closing = () => isClosing(claim.botId, claim.generation, claim.ownerKey);
    if (closing()) return null;
    const scoped = resourceNames(config, claim.botId, claim.ownerKey);
    const matched = await engine.inspectContainer(scoped.container);
    const names = matched ? scoped : resourceNames(config, claim.botId);
    const found = matched ?? await engine.inspectContainer(names.container);
    const ip = found?.networks[names.network];
    if (closing() || !found?.running || !ip || !isIPv4(ip) || found.labels[LABEL.generation] !== String(claim.generation) ||
        !labelsMatch(found.labels, ownerLabels(config, claim.ownerKey, claim.botId, "computer")) ||
        (claim.instance && claim.instance !== found.instance) || claim.expiresAt <= now()) return null;
    const token = computerToken(config, claim.ownerKey, claim.botId, claim.generation, found.labels[LABEL.boot]);
    return {
      instance: found.instance,
      origin: `http://${ip}:${COMPUTER_PORT}`,
      authorization: `Bearer ${token}`,
      desktopToken: desktopKey(token),
      desktop: { container: names.container, origin: `http://${ip}:${COMPUTER_PORT}`, token, botId: claim.botId, ownerKey: claim.ownerKey, generation: claim.generation },
    };
  };
  const claimIsCurrent = (claim: Parameters<typeof target>[0]) =>
    claim.expiresAt > now() && !isClosing(claim.botId, claim.generation, claim.ownerKey);
  const attached = (endpoint: NonNullable<Awaited<ReturnType<typeof target>>>, timeoutMs?: number) =>
    probe(endpoint.origin, timeoutMs).catch(() => false);
  const attachedTarget = async (claim: Parameters<typeof target>[0]) => {
    const endpoint = await target(claim);
    return endpoint && await attached(endpoint) && claimIsCurrent(claim) ? endpoint : null;
  };
  // One desktop start per computer instance; concurrent callers wait for the same start.
  const starting = new Map<string, Promise<boolean>>();
  // Per computer owner, the instance whose one desktop start already ran. A desktop that failed or
  // exited is not started again there: that computer retires once idle and its replacement starts one.
  const desktopStarted = new Map<string, string>();
  /** The target, with its desktop started on first use; null when the desktop cannot start. */
  const desktopTarget = async (claim: Parameters<typeof target>[0], accept: (endpoint: NonNullable<Awaited<ReturnType<typeof target>>>) => boolean = () => true) => {
    const endpoint = await target(claim);
    // A request that fails its own checks never starts a desktop.
    if (!endpoint || !accept(endpoint)) return null;
    const start = now();
    let pending = starting.get(endpoint.instance);
    if (!pending) {
      // Registered before the first await, so a concurrent caller cannot start a second desktop.
      const { instance } = endpoint;
      pending = (async () => {
        if (await attached(endpoint)) return true;
        if (desktopStarted.get(claim.ownerKey) === instance || !claimIsCurrent(claim)) return false;
        desktopStarted.set(claim.ownerKey, instance);
        return await startDesktop(engine, config, endpoint.desktop, attach);
      })()
        .catch(() => false)
        .finally(() => starting.delete(instance));
      starting.set(instance, pending);
    }
    if (!await pending) {
      logEvent({ event: "supervisor.desktop_not_ready", desktopMs: Math.max(0, Math.round(now() - start)), botId: claim.botId, generation: claim.generation });
      return null;
    }
    return claimIsCurrent(claim) ? endpoint : null;
  };
  const relay = async (botId: string, authorization: string | undefined) => {
    const claim = authorize(botId, authorization);
    if (claim?.purpose !== "relay") return null;
    const endpoint = await attachedTarget(claim);
    if (!endpoint) return null;
    const expiry = AbortSignal.timeout(Math.max(0, claim.expiresAt - now()));
    if (claim.mode === "view") return { ...endpoint, mode: claim.mode, signal: expiry };
    const active = controls.get(claim.ownerKey);
    if (active?.sessionId !== claim.sessionId || active.instance !== endpoint.instance || active.generation !== claim.generation) return null;
    return { ...endpoint, mode: claim.mode, signal: AbortSignal.any([expiry, active.abort.signal]) };
  };
  async function capture(endpoint: NonNullable<Awaited<ReturnType<typeof target>>>, command: CaptureCommand): Promise<CaptureReply> {
    try {
      const response = await fetch(new URL("/teach", endpoint.origin), {
        method: "POST", headers: { authorization: endpoint.authorization, "content-type": "application/json" },
        body: JSON.stringify(command), redirect: "error", signal: AbortSignal.timeout(4_000),
      });
      if (response.ok) return CaptureReplySchema.parse(await response.json());
      await response.body?.cancel();
    } catch {
      // A failed capture request cannot confer or extend screen control.
    }
    return { status: "unavailable" };
  }
  function scheduleControlExpiry(ownerKey: string, active: NonNullable<ReturnType<typeof controls.get>>) {
    clearTimeout(active.timer);
    active.timer = setTimeout(() => {
      active.abort.abort();
      if (controls.get(ownerKey) === active) {
        controls.delete(ownerKey);
        rememberActivity(ownerKey, active.generation);
      }
    }, Math.max(0, active.expiresAt - now()));
    active.timer.unref();
  }
  return {
    async teach(botId: string, authorization: string | undefined): Promise<CaptureReply | null> {
      const claim = authorize(botId, authorization);
      if (claim?.purpose !== "teach") return null;
      const endpoint = await target(claim);
      const { ownerKey, generation } = claim;
      const active = controls.get(ownerKey);
      if (!endpoint || !active || active.expiresAt <= now() || active.abort.signal.aborted ||
          active.sessionId !== claim.sessionId || active.generation !== generation || active.instance !== endpoint.instance ||
          isClosing(botId, generation, ownerKey) || takeovers.get(ownerKey)?.instance === endpoint.instance) return null;
      const { id, action } = claim.capture;
      const previous = active.teaching;
      if (action === "start" && previous && previous.expiresAt <= now()) {
        const result = await capture(endpoint, { id: previous.id, action: "discard" });
        if (active.teaching === previous && result.status !== "unavailable") {
          active.abort.signal.removeEventListener("abort", previous.cancel);
          delete active.teaching;
        }
        if (active.abort.signal.aborted || takeovers.get(ownerKey)?.instance === endpoint.instance) return null;
      }
      if (action !== "start") {
        const teaching = active.teaching;
        if (teaching?.id !== id) return null;
        const result = await capture(endpoint, claim.capture);
        if (action === "discard" && result.status !== "unavailable" && active.teaching === teaching) {
          active.abort.signal.removeEventListener("abort", teaching.cancel);
          delete active.teaching;
        }
        return active.abort.signal.aborted ? null : result;
      }
      if (active.teaching || operating.get(ownerKey)?.instance === endpoint.instance) return { status: "busy" };
      const discard = () => capture(endpoint, { id, action: "discard" });
      const teaching = { id, expiresAt: now() + TEACH_DURATION_MS, cancel: () => { void discard(); }, protectedRequests: new Set<string>() };
      active.teaching = teaching;
      active.abort.signal.addEventListener("abort", teaching.cancel, { once: true });
      const result = await capture(endpoint, claim.capture);
      if (active.abort.signal.aborted || active.teaching !== teaching || result.status !== "ok") {
        await discard();
        active.abort.signal.removeEventListener("abort", teaching.cancel);
        if (active.teaching === teaching) delete active.teaching;
      }
      return active.abort.signal.aborted ? null : result;
    },
    async protectedTeachInput(botId: string, authorization: string | undefined, sealed: string): Promise<TeachProtectedInputResult | null> {
      const claim = authorize(botId, authorization);
      if (!key || claim?.purpose !== "teach-input") return null;
      const endpoint = await target(claim);
      const active = controls.get(claim.ownerKey);
      const teaching = active?.teaching;
      if (!endpoint || !active || !teaching || teaching.id !== claim.id || teaching.expiresAt <= now() ||
          active.sessionId !== claim.sessionId || active.instance !== endpoint.instance || active.generation !== claim.generation ||
          active.expiresAt <= now() || active.abort.signal.aborted || isClosing(botId, claim.generation, claim.ownerKey) ||
          takeovers.get(claim.ownerKey)?.instance === endpoint.instance) return null;
      if (teaching.protectedRequests.has(claim.requestId) || teaching.protectedRequests.size >= 128) return { status: "refused" };
      try {
        const value = openTeachInput(key, claim.id, claim.requestId, sealed);
        const payload = sealTeachInput(endpoint.desktopToken, claim.id, null, value);
        teaching.protectedRequests.add(claim.requestId);
        const response = await fetch(new URL("/teach/protected-input", endpoint.origin), {
          method: "POST", headers: { authorization: endpoint.authorization, "content-type": "application/json" },
          body: JSON.stringify({ id: claim.id, sealed: payload }), redirect: "error",
          signal: AbortSignal.any([active.abort.signal, AbortSignal.timeout(7_000)]),
        });
        if (response.ok) return TeachProtectedInputResultSchema.parse(await response.json());
        await response.body?.cancel();
      } catch {
        // Keep upstream diagnostics and the protected value out of the response.
      }
      return { status: "unavailable" };
    },
    inUse(ownerKey: string, generation: number, activity: "idle" | "owner" | "maintenance") {
      const key = activityKey(ownerKey, generation);
      if (terminals.get(key)?.size || operating.get(ownerKey)?.generation === generation || takeovers.get(ownerKey)?.generation === generation) return true;
      const control = controls.get(ownerKey);
      const hasControl = control?.generation === generation && control.expiresAt > now();
      return (activity !== "owner" && hasControl) || (activity === "idle" && (recentActivity.get(key)?.until ?? 0) > now());
    },
    revokeControl(ownerKey: string) {
      controls.get(ownerKey)?.abort.abort();
      controls.delete(ownerKey);
      takeovers.get(ownerKey)?.settle("expired");
      operating.get(ownerKey)?.abort.abort();
      operating.delete(ownerKey);
    },
    async pending(authorization: string | undefined) {
      const claim = readClaim(authorization);
      if (claim?.purpose !== "takeover-list") return null;
      const items = await Promise.all([...takeovers].filter(([, pending]) => pending.userId === claim.userId)
        .map(async ([ownerKey, pending]) => {
          const endpoint = await target(pending).catch(() => null);
          return endpoint && claim.expiresAt > now() && takeovers.get(ownerKey) === pending
            ? { botId: pending.botId, takeoverId: pending.id, generation: pending.generation } : null;
        }));
      return { items: items.filter((item) => item !== null) };
    },
    async mode(botId: string, authorization: string | undefined) {
      const claim = authorize(botId, authorization);
      if (claim?.purpose === "instance") {
        const endpoint = await target(claim);
        return endpoint ? { instance: endpoint.instance } : null;
      }
      if (claim?.purpose !== "session" && claim?.purpose !== "renew" && claim?.purpose !== "view-if-attached") return null;
      if (claim.purpose === "session" && claim.action !== "view" && !claim.instance) return null;
      const endpoint = claim.purpose === "session" ? await desktopTarget(claim)
        : claim.purpose === "renew" ? await attachedTarget(claim) : await target(claim);
      const { ownerKey } = claim;
      if (!endpoint) return null;
      if (claim.purpose === "view-if-attached") {
        const ready = await attached(endpoint, 250);
        if (!claimIsCurrent(claim)) return null;
        if (!ready) return { desktopAttached: false };
      }
      const pending = takeovers.get(ownerKey);
      const takeover = pending?.instance === endpoint.instance ? pending : undefined;
      const result = { instance: endpoint.instance, ...(takeover ? { takeoverId: takeover.id } : {}) };
      if (claim.purpose === "renew") {
        const active = controls.get(ownerKey);
        if (!active || active.expiresAt <= now() || active.sessionId !== claim.sessionId || active.instance !== endpoint.instance || active.generation !== claim.generation) return null;
        active.expiresAt = Math.max(active.expiresAt, claim.expiresAt);
        scheduleControlExpiry(ownerKey, active);
        return result;
      }
      if (claim.purpose === "view-if-attached") return result;
      if (claim.action === "control" && operating.get(ownerKey)?.instance === endpoint.instance) return null;
      if ((claim.action === "done" || claim.action === "skip") && (!takeover || takeover.id !== claim.takeoverId)) return null;
      if (claim.action !== "view") {
        const previous = controls.get(ownerKey);
        previous?.abort.abort();
        if (previous) rememberActivity(ownerKey, previous.generation);
        controls.delete(ownerKey);
      }
      if (claim.action === "control") {
        const active: NonNullable<ReturnType<typeof controls.get>> = {
          sessionId: claim.sessionId, generation: claim.generation, instance: endpoint.instance, abort: new AbortController(), expiresAt: claim.expiresAt,
        };
        controls.set(ownerKey, active);
        scheduleControlExpiry(ownerKey, active);
        active.abort.signal.addEventListener("abort", () => clearTimeout(active.timer), { once: true });
      }
      if (claim.action === "done" || claim.action === "skip") {
        takeover?.settle(claim.action === "done" ? "done" : "skipped");
        return { instance: endpoint.instance };
      }
      return result;
    },
    async operation(botId: string, envelope: DesktopEnvelope, signal: AbortSignal): Promise<Response | null> {
      const { authority, operation } = envelope;
      if (authority.botId !== botId) return null;
      const ownerKey = ownerKeyFor(authority.userId, botId);
      const endpoint = await desktopTarget({ ...authority, ownerKey }, ({ desktopToken }) => verifyDesktopOperation(desktopToken, envelope, now()));
      if (!endpoint || isClosing(botId, authority.generation, ownerKey) || !verifyDesktopOperation(endpoint.desktopToken, envelope, now())) return null;
      if (controls.get(ownerKey)?.instance === endpoint.instance || takeovers.get(ownerKey)?.instance === endpoint.instance ||
          operating.get(ownerKey)?.instance === endpoint.instance) {
        return Response.json({ error: "busy" }, { headers: { "cache-control": "no-store" } });
      }
      takeovers.get(ownerKey)?.settle("expired");
      operating.get(ownerKey)?.abort.abort();
      const active = { instance: endpoint.instance, generation: authority.generation, abort: new AbortController() };
      operating.set(ownerKey, active);
      const actionSignal = AbortSignal.any([signal, active.abort.signal]);
      try {
        const response = await fetch(new URL(`/${desktopRoute(operation)}`, endpoint.origin), {
          method: "POST", headers: { authorization: endpoint.authorization, "content-type": "application/json" },
          body: JSON.stringify(envelope), redirect: "error", signal: AbortSignal.any([actionSignal, AbortSignal.timeout(DESKTOP_TIMEOUT_MS + 5_000)]),
        });
        if (response.ok && operation.command !== "takeover") return response;
        if (response.ok && key && (await response.json() as { ok?: boolean }).ok === true) {
          if (actionSignal.aborted || operating.get(ownerKey) !== active) {
            return Response.json({ takeover: "expired" }, { headers: { "cache-control": "no-store" } });
          }
          const expiresAt = Math.min(now() + TAKEOVER_TIMEOUT_MS, authority.expiresAt);
          const deadline = AbortSignal.any([actionSignal, AbortSignal.timeout(Math.max(0, expiresAt - now()))]);
          const result = new Promise<"done" | "skipped" | "expired">((resolve) => {
            const abort = () => settle("expired");
            const settle = (outcome: "done" | "skipped" | "expired") => {
              deadline.removeEventListener("abort", abort);
              takeovers.delete(ownerKey);
              rememberActivity(ownerKey, authority.generation);
              resolve(outcome);
            };
            takeovers.set(ownerKey, {
              id: authority.operationId, userId: authority.userId, botId, generation: authority.generation,
              instance: endpoint.instance, ownerKey, expiresAt, settle,
            });
            deadline.addEventListener("abort", abort, { once: true });
            if (deadline.aborted) abort();
          });
          operating.delete(ownerKey);
          return Response.json({ takeover: await result }, { headers: { "cache-control": "no-store" } });
        }
        if (!response.bodyUsed) await response.body?.cancel();
      } catch {
        return Response.json({ error: "unavailable" }, { headers: { "cache-control": "no-store" } });
      } finally {
        if (operating.get(ownerKey) === active) operating.delete(ownerKey);
      }
      return Response.json({ error: "unavailable" }, { headers: { "cache-control": "no-store" } });
    },
    async asset(botId: string, authorization: string | undefined, asset: string, signal: AbortSignal) {
      if (!isScreenAsset(asset)) return null;
      const endpoint = await relay(botId, authorization);
      if (!endpoint) return null;
      return screenAsset(new URL(`/v1/screen/${asset}`, endpoint.origin), asset, {
        authorization: endpoint.authorization, signal: AbortSignal.any([endpoint.signal, signal]),
      });
    },
    async screenshot(botId: string, authorization: string | undefined, signal: AbortSignal) {
      const claim = authorize(botId, authorization);
      if (claim?.purpose !== "screenshot") return null;
      const endpoint = await attachedTarget(claim);
      if (!endpoint) return null;
      return fetch(new URL("/v1/screenshot", endpoint.origin), {
        method: "POST", headers: { authorization: endpoint.authorization }, redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(6_000, Math.max(1, claim.expiresAt - now())))]),
      }).catch(() => claim.expiresAt <= now() ? null : new Response(null, { status: 502 }));
    },
    async files(botId: string, authorization: string | undefined, operation: "list" | "download", path: string, signal: AbortSignal) {
      const claim = authorize(botId, authorization);
      if (claim?.purpose !== "owner-file" ||
          claim.operation !== operation || claim.pathHash !== ownerFilePathHash(path)) return null;
      const body = OwnerFilePathSchema.safeParse({ path });
      if (!body.success) return null;
      const endpoint = await target(claim);
      if (!endpoint) return null;
      return fetch(new URL(`/v1/owner-files/${operation}`, endpoint.origin), {
        method: "POST", headers: { authorization: endpoint.authorization, "content-type": "application/json" },
        body: JSON.stringify(body.data), redirect: "error",
        signal: operation === "list" ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : signal,
      });
    },
    async upload(botId: string, path: string, input: Request) {
      const claim = authorize(botId, input.headers.get("authorization") ?? undefined);
      const size = ownerUploadSize(input.headers.get(OWNER_UPLOAD_SIZE_HEADER));
      if (claim?.purpose !== "owner-upload" || !OwnerUploadPathSchema.safeParse(path).success ||
          claim.pathHash !== ownerFilePathHash(path) || size === null || (!input.body && size !== 0)) return null;
      if (size !== claim.sizeBytes) return null;
      const endpoint = await target(claim);
      const active = controls.get(claim.ownerKey);
      if (!endpoint || !active || active.expiresAt <= now() || active.abort.signal.aborted ||
          active.sessionId !== claim.sessionId || active.generation !== claim.generation || active.instance !== endpoint.instance) return null;
      const expiresAt = Math.min(active.expiresAt, claim.expiresAt);
      const id = crypto.randomUUID();
      const relay = new AbortController();
      const signal = AbortSignal.any([input.signal, active.abort.signal]);
      let forwardedExpiry = expiresAt;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const renew = async () => {
        if (signal.aborted || relay.signal.aborted) return;
        const next = active.expiresAt;
        if (next > forwardedExpiry) {
          const response = await fetch(new URL("/v1/owner-files/renew", endpoint.origin), {
            method: "POST", redirect: "error", signal: AbortSignal.any([signal, relay.signal, AbortSignal.timeout(5_000)]),
            headers: { authorization: endpoint.authorization, "content-type": "application/json" },
            body: JSON.stringify({ id, expiresAt: next }),
          }).catch(() => undefined);
          await response?.body?.cancel().catch(() => {});
          if (response?.ok) forwardedExpiry = next;
        }
        if (!signal.aborted && !relay.signal.aborted) timer = setTimeout(() => { void renew(); }, 2_000);
      };
      timer = setTimeout(() => { void renew(); }, 2_000);
      const init = {
        method: "POST",
        headers: {
          authorization: endpoint.authorization, "content-type": "application/octet-stream", [OWNER_UPLOAD_SIZE_HEADER]: String(size),
          "x-ownbot-path": Buffer.from(path).toString("base64url"), "x-ownbot-expires-at": String(expiresAt),
          "x-ownbot-upload-id": id,
        },
        body: input.body, duplex: "half" as const, redirect: "error" as const, signal,
      };
      return fetch(new URL("/v1/owner-files/upload", endpoint.origin), init)
        .catch(() => active.abort.signal.aborted || forwardedExpiry <= now() ? null : new Response(null, { status: 502 }))
        .finally(() => { clearTimeout(timer); relay.abort(); });
    },
    upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
      socket.on("error", () => socket.destroy());
      const path = /^\/computers\/([a-f0-9-]{36})\/(screen|terminal)$/.exec(request.url ?? "");
      const reject = () => {
        if (!socket.destroyed) socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      };
      if (!path?.[1]) return reject();
      if (path[2] === "terminal") {
        const claim = authorize(path[1], request.headers.authorization);
        if (claim?.purpose !== "terminal-relay") return reject();
        void target(claim).then((endpoint) => {
          if (!endpoint || socket.destroyed || isClosing(claim.botId, claim.generation, claim.ownerKey)) return reject();
          const key = activityKey(claim.ownerKey, claim.generation);
          const active = terminals.get(key) ?? new Set<Duplex>();
          active.add(socket);
          terminals.set(key, active);
          socket.once("close", () => {
            active.delete(socket);
            if (active.size === 0) terminals.delete(key);
            rememberActivity(claim.ownerKey, claim.generation);
          });
          relayScreenSocket(request, socket, head, new URL("/v1/terminal", endpoint.origin), endpoint.authorization,
            AbortSignal.timeout(TERMINAL_SESSION_MS));
        }).catch(reject);
        return;
      }
      void relay(path[1], request.headers.authorization).then((endpoint) => {
        if (!endpoint) return reject();
        relayScreenSocket(request, socket, head, new URL(`/v1/screen/${endpoint.mode}`, endpoint.origin), endpoint.authorization, endpoint.signal);
      }).catch(reject);
    },
  };
}

export type SupervisorScreens = ReturnType<typeof createSupervisorScreens>;
