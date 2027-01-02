import { desktopKey } from "../../../../packages/contracts/src/sandbox-desktop.node.ts";
import type { KubernetesSandboxProvider } from "@ownbot/adapters";
import { randomUUID } from "node:crypto";
import { WORKSPACE_PREVIEW_MAX_BYTES, OWNER_UPLOAD_SIZE_HEADER, OwnerFileListSchema, OwnerFilePathSchema, OwnerUploadPathSchema, SCREENSHOT_MAX_BYTES, SCREEN_TTL_MS, ScreenModeResultSchema, ScreenSessionSchema, SupervisorTakeoversSchema, TerminalSessionSchema, WorkspaceRevisionsSchema, ownerUploadSize, type ComputerLifecycleAction, type ComputerMaintenance, type ComputerPanelStatus, type ScreenAction } from "@ownbot/contracts";
import { SandboxInUseError, SandboxRequestError, SandboxUnavailableError } from "@ownbot/adapter-kit";
import { getAccessibleBot, getBotComputer, getHostOwnerId, hasActiveBotAccess, insertAuditEvent, listComputerCommandEvents, markTerminalWorkspacePending, type Db } from "@ownbot/db";
import { SandboxBusyError, computerOwnerKey, type SandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import { ownerFilePathHash, signScreenToken, verifyScreenToken, type ScreenClaims, type ScreenTargetClaims } from "../../../../packages/contracts/src/screen-token.node.ts";
import { fileContentSafetyHeaders, filePreviewResponse } from "./file-preview.ts";
import { DESKTOP_START_TIMEOUT_MS, CaptureReplySchema, TeachProtectedInputResultSchema, type CaptureCommand, type CaptureReply, type TeachProtectedInputResult } from "@ownbot/contracts";
import { sealTeachInput } from "../../../../packages/contracts/src/sandbox-desktop.node.ts";
import { foldComputerActivity, type ComputerCommandEvent } from "./computer-activity.ts";

export class SandboxScreenError extends Error {
  constructor(readonly code: "not_found" | "screen_unavailable" | "too_large" | "insufficient_space" | "busy" | "provider_private_only" | "backup_failed") {
    super(code);
    this.name = "SandboxScreenError";
  }
}

export interface SandboxScreenSettings {
  key: string;
  origin: string;
  supervisorUrl?: string;
  kubernetes?: Pick<KubernetesSandboxProvider, "screenTarget" | "screenControl">;
  deployment: string;
}

interface Scope { userId: string; botId: string }
type TerminalClaim = Extract<ScreenClaims, { purpose: "terminal" }>;

export function createSandboxScreenService(
  ports: {
    ownsBot(scope: Scope): Promise<boolean>;
    canUseComputer?(scope: Scope): Promise<boolean>;
    /** Whether every reply runs inside the bot's computer (a CLI provider), so warming it saves a cold start. */
    repliesNeedComputer?(scope: Scope): Promise<boolean>;
    canUseTerminal?(scope: Scope): Promise<boolean>;
    uploadLimit?(scope: Scope): Promise<number>;
    generation(scope: Scope): Promise<number | null>;
    panelStatus(scope: Scope): Promise<ComputerPanelStatus>;
    audit(scope: Scope, generation: number, action: Exclude<ScreenAction, "view">): Promise<void>;
    auditDownload(scope: Scope, generation: number, path: string): Promise<void>;
    auditScreenshot(scope: Scope, generation: number): Promise<void>;
    markUploadPending(scope: Scope, generation: number): Promise<void>;
    auditUpload(scope: Scope, generation: number, path: string): Promise<void>;
    commandEvents(scope: Scope): Promise<ComputerCommandEvent[]>;
    fetch?: typeof fetch;
    now?: () => number;
  },
  settings?: SandboxScreenSettings,
  lifecycle?: Pick<SandboxLifecycle, "start" | "stop" | "heartbeat"> & Partial<Pick<SandboxLifecycle, "maintain" | "workspaceFiles">>,
) {
  const request = ports.fetch ?? fetch;
  const now = ports.now ?? Date.now;
  const canUseComputer = ports.canUseComputer ?? ports.ownsBot;
  async function supervisor(config: SandboxScreenSettings, path: string, claims: ScreenClaims, timeoutMs = DESKTOP_START_TIMEOUT_MS + 5_000): Promise<unknown> {
    if (!config.supervisorUrl) return null;
    try {
      const response = await request(new URL(path, config.supervisorUrl), {
        method: "POST", headers: { authorization: `Bearer ${signScreenToken(config.key, claims)}` },
        redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) return await response.json();
      await response.body?.cancel();
    } catch {
      // Transport errors may contain capability or deployment details.
    }
    return null;
  }
  async function requireRunning(scope: Scope, canUse = canUseComputer) {
    if (!await canUse(scope)) throw new SandboxScreenError("not_found");
    if (!settings) throw new SandboxScreenError("screen_unavailable");
    const generation = await ports.generation(scope);
    if (generation === null) throw new SandboxScreenError("screen_unavailable");
    return { config: settings, generation };
  }
  async function screenCapability(scope: Scope, capability: string, control = false) {
    if (!settings || !await canUseComputer(scope)) throw new SandboxScreenError("not_found");
    const claim = verifyScreenToken(settings.key, capability, now());
    if (claim?.purpose !== "relay" || (control && claim.mode !== "control") ||
        claim.userId !== scope.userId || claim.botId !== scope.botId ||
        claim.ownerKey !== computerOwnerKey(settings.deployment, scope.userId, scope.botId) ||
        await ports.generation(scope) !== claim.generation || claim.expiresAt <= now()) throw new SandboxScreenError("not_found");
    return { config: settings, claim };
  }
  async function scopedTransfer(config: SandboxScreenSettings, route: string, claim: ScreenTargetClaims, init: RequestInit) {
    if (config.kubernetes) {
      if (claim.purpose !== "screenshot" && claim.purpose !== "owner-upload") throw new SandboxScreenError("not_found");
      const signal = init.signal ?? AbortSignal.timeout(6_000);
      const endpoint = await config.kubernetes.screenTarget(claim, signal);
      if (!endpoint || claim.expiresAt <= now()) throw new SandboxScreenError("not_found");
      const headers = new Headers(init.headers);
      headers.set("authorization", endpoint.authorization);
      let destination = "/v1/screenshot";
      if (claim.purpose === "owner-upload") {
        const path = new URL(route, "http://localhost").searchParams.get("path");
        if (!path || claim.pathHash !== ownerFilePathHash(path)) throw new SandboxScreenError("not_found");
        destination = "/v1/owner-files/upload";
        headers.set("x-ownbot-path", Buffer.from(path).toString("base64url"));
        headers.set("x-ownbot-expires-at", String(claim.expiresAt));
        headers.set("x-ownbot-screen-session", claim.sessionId);
        headers.set("x-ownbot-upload-id", randomUUID());
      }
      const response = await request(new URL(destination, endpoint.origin), {
        ...init, signal, headers, redirect: "error",
      }).catch(() => { throw new SandboxScreenError("screen_unavailable"); });
      if (response.ok) return response;
      await response.body?.cancel().catch(() => {});
      if (response.status === 507) throw new SandboxScreenError("insufficient_space");
      if (response.status === 413) throw new SandboxScreenError("too_large");
      if ([403, 404, 409].includes(response.status)) throw new SandboxScreenError("not_found");
      throw new SandboxScreenError("screen_unavailable");
    }
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${signScreenToken(config.key, claim)}`);
    const response = await request(new URL(route, config.supervisorUrl), { ...init, headers, redirect: "error" })
      .catch(() => { throw new SandboxScreenError(claim.expiresAt <= now() ? "not_found" : "screen_unavailable"); });
    if (response.ok) return response;
    await response.body?.cancel().catch(() => {});
    if (response.status === 507) throw new SandboxScreenError("insufficient_space");
    if (response.status === 413) throw new SandboxScreenError("too_large");
    if ([403, 404, 409].includes(response.status)) throw new SandboxScreenError("not_found");
    throw new SandboxScreenError("screen_unavailable");
  }
  function claimsFor(scope: Scope, config: SandboxScreenSettings, generation: number) {
    return {
      ...scope, generation, ownerKey: computerOwnerKey(config.deployment, scope.userId, scope.botId),
      sessionId: randomUUID(), expiresAt: now() + SCREEN_TTL_MS,
    };
  }
  function workspaceError(error: unknown): never {
    if (error instanceof SandboxBusyError || error instanceof SandboxInUseError) throw new SandboxScreenError("busy");
    if (error instanceof SandboxRequestError && (error.code === "not_found" || error.code === "too_large" || error.code === "insufficient_space")) throw new SandboxScreenError(error.code);
    if (error instanceof SandboxUnavailableError && error.reason === "backup_failed") throw new SandboxScreenError("backup_failed");
    throw new SandboxScreenError("screen_unavailable");
  }
  async function ownerFile(scope: Scope, operation: "list" | "download", path: string, signal: AbortSignal, preview = false) {
    if (!await canUseComputer(scope)) throw new SandboxScreenError("not_found");
    if (!settings) throw new SandboxScreenError("screen_unavailable");
    const body = OwnerFilePathSchema.safeParse({ path });
    if (!body.success) throw new SandboxScreenError("not_found");
    const generation = await ports.generation(scope);
    if (generation === null) {
      if (!lifecycle?.workspaceFiles || (operation === "download" && !preview)) throw new SandboxScreenError("screen_unavailable");
      return lifecycle.workspaceFiles(scope, { action: operation === "list" ? "list" : "preview", path: body.data.path }, signal).catch(workspaceError);
    }
    const config = settings;
    if (config.kubernetes) {
      const endpoint = await config.kubernetes.screenTarget(claimsFor(scope, config, generation), signal);
      if (!endpoint) throw new SandboxScreenError("screen_unavailable");
      const response = await request(new URL(`/v1/owner-files/${operation}`, endpoint.origin), {
        method: "POST", body: JSON.stringify(body.data),
        headers: { authorization: endpoint.authorization, "content-type": "application/json" }, redirect: "error",
        signal: operation === "list" ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : signal,
      }).catch(() => { throw new SandboxScreenError("screen_unavailable"); });
      if (response.ok) return { response, generation };
      await response.body?.cancel();
      if (response.status === 413) throw new SandboxScreenError("too_large");
      if ([403, 404, 409].includes(response.status)) throw new SandboxScreenError("not_found");
      throw new SandboxScreenError("screen_unavailable");
    }
    const url = new URL(`/computers/${scope.botId}/files/${operation}`, config.supervisorUrl);
    url.searchParams.set("path", body.data.path);
    const claims = claimsFor(scope, config, generation);
    const { instance } = await screenMode(config, { ...claims, purpose: "instance" });
    const token = signScreenToken(config.key, { ...claims, instance, purpose: "owner-file", operation, pathHash: ownerFilePathHash(body.data.path) });
    const response = await request(url, {
      headers: { authorization: `Bearer ${token}` }, redirect: "error",
      signal: operation === "list" ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : signal,
    }).catch(() => { throw new SandboxScreenError("screen_unavailable"); });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 413) throw new SandboxScreenError("too_large");
      if ([403, 404, 409].includes(response.status)) throw new SandboxScreenError("not_found");
      throw new SandboxScreenError("screen_unavailable");
    }
    return { response, generation };
  }
  async function screenMode(config: SandboxScreenSettings, claims: Extract<ScreenClaims, { purpose: "instance" | "session" | "renew" }>): Promise<{ instance: string; takeoverId?: string | undefined }> {
    if (config.kubernetes) {
      const signal = AbortSignal.timeout(DESKTOP_START_TIMEOUT_MS + 5_000);
      if (claims.purpose === "renew" || (claims.purpose === "session" && claims.action !== "view")) {
        if (!claims.instance) throw new SandboxScreenError("not_found");
        if (claims.purpose === "session" && (claims.action === "done" || claims.action === "skip")) {
          throw new SandboxUnavailableError("kubernetes_takeover_unavailable");
        }
        const result = await config.kubernetes.screenControl({ ...claims, instance: claims.instance },
          claims.purpose === "renew" ? "renew" : claims.action === "control" ? "acquire" : "release", signal);
        if (!result) throw new SandboxScreenError("not_found");
        return result;
      }
      const endpoint = await config.kubernetes.screenTarget(claims, signal, claims.purpose === "session" ? "start" : false);
      if (!endpoint) throw new SandboxScreenError("screen_unavailable");
      return { instance: endpoint.instance };
    }
    const result = ScreenModeResultSchema.safeParse(await supervisor(config, `/computers/${claims.botId}/screen-mode`, claims));
    if (!result.success) throw new SandboxScreenError("screen_unavailable");
    return result.data;
  }
  async function attachedView(config: SandboxScreenSettings, claims: ReturnType<typeof claimsFor>, timeoutMs: number) {
    if (config.kubernetes) {
      const endpoint = await config.kubernetes.screenTarget(claims, AbortSignal.timeout(timeoutMs), "attached");
      return endpoint ? { instance: endpoint.instance, takeoverId: undefined } : null;
    }
    const result = ScreenModeResultSchema.safeParse(await supervisor(config, `/computers/${claims.botId}/screen-mode`,
      { ...claims, purpose: "view-if-attached" }, timeoutMs));
    return result.success ? result.data : null;
  }
  function sessionUrl(config: SandboxScreenSettings, claim: Extract<ScreenClaims, { purpose: "relay" }>, takeoverId?: string) {
    const token = signScreenToken(config.key, claim);
    const url = new URL(`/screen/${token}/embed.html`, config.origin);
    if (claim.mode === "view") url.searchParams.set("view_only", "true");
    return ScreenSessionSchema.parse({ mode: claim.mode, expiresAt: new Date(claim.expiresAt).toISOString(), url: url.href,
      ...(takeoverId ? { takeoverId } : {}),
    });
  }
  async function status(scope: Scope): Promise<ComputerPanelStatus> {
    if (!await canUseComputer(scope)) throw new SandboxScreenError("not_found");
    return settings ? ports.panelStatus(scope) : { state: "unavailable" };
  }
  return {
    async screenshot(scope: Scope, capability: string, signal: AbortSignal) {
      const { config, claim } = await screenCapability(scope, capability);
      const { mode: _mode, ...target } = claim;
      const response = await scopedTransfer(config, `/computers/${scope.botId}/screenshot`, {
        ...target, purpose: "screenshot",
      }, { method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(DESKTOP_START_TIMEOUT_MS + 8_000, Math.max(1, claim.expiresAt - now())))]) });
      const reader = response.body?.getReader();
      if (!reader) throw new SandboxScreenError("screen_unavailable");
      const frame = new Uint8Array(SCREENSHOT_MAX_BYTES);
      let length = 0;
      try {
        if (response.headers.get("content-type") !== "image/jpeg") throw new Error();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value.byteLength > frame.length - length) throw new Error();
          frame.set(value, length);
          length += value.byteLength;
        }
        if (length < 4 || frame[0] !== 0xff || frame[1] !== 0xd8 || frame[length - 2] !== 0xff || frame[length - 1] !== 0xd9) throw new Error();
      } catch {
        await reader.cancel().catch(() => {});
        throw new SandboxScreenError("screen_unavailable");
      } finally {
        reader.releaseLock();
      }
      await screenCapability(scope, capability);
      if (signal.aborted) throw new SandboxScreenError("screen_unavailable");
      await ports.auditScreenshot(scope, claim.generation);
      const stamp = new Date(now()).toISOString().slice(0, 19).replace(/[:T]/g, "-");
      return new Response(frame.subarray(0, length), { headers: {
        ...fileContentSafetyHeaders, "content-type": "image/jpeg", "content-length": String(length),
        "content-disposition": `attachment; filename="screen-${stamp}.jpg"`,
        "cache-control": "private, no-store, no-transform", "referrer-policy": "no-referrer",
      } });
    },
    async uploadFile(scope: Scope, capability: string, path: string, input: Request) {
      const { config, claim } = await screenCapability(scope, capability, true);
      const parsed = OwnerUploadPathSchema.safeParse(path);
      const contentLength = input.headers.get("content-length");
      const sizeBytes = ownerUploadSize(input.headers.get(OWNER_UPLOAD_SIZE_HEADER) ?? contentLength);
      if (!parsed.success || sizeBytes === null || (!input.body && sizeBytes !== 0)) throw new SandboxScreenError("not_found");
      const wireSize = ownerUploadSize(contentLength);
      if (contentLength !== null && wireSize !== sizeBytes) throw new SandboxScreenError("not_found");
      if (ports.uploadLimit && sizeBytes > await ports.uploadLimit(scope)) throw new SandboxScreenError("too_large");
      // Preserve the write in the next checkpoint even if the client disconnects after it commits.
      await ports.markUploadPending(scope, claim.generation);
      let received = 0;
      let tooLarge = false;
      const body = input.body?.pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        transform(chunk, stream) {
          received += chunk.byteLength;
          if (received > sizeBytes) {
            tooLarge = true;
            throw new SandboxScreenError("too_large");
          }
          stream.enqueue(chunk);
        },
      }));
      const { mode: _mode, ...target } = claim;
      const query = new URLSearchParams({ path: parsed.data });
      const init = {
        // Keep HTTP framing independent of the signed size so the writer must see EOF before committing.
        method: "POST", headers: { "content-type": "application/octet-stream", [OWNER_UPLOAD_SIZE_HEADER]: String(sizeBytes) },
        body, duplex: "half" as const, signal: input.signal,
      };
      const response = await scopedTransfer(config, `/computers/${scope.botId}/files/upload?${query}`, {
        ...target, purpose: "owner-upload", pathHash: ownerFilePathHash(parsed.data), sizeBytes,
      }, init).catch((error) => { throw tooLarge ? new SandboxScreenError("too_large") : error; });
      await response.body?.cancel().catch(() => {});
      await ports.auditUpload(scope, claim.generation, parsed.data);
    },
    async activity(scope: Scope) {
      if (!await canUseComputer(scope)) throw new SandboxScreenError("not_found");
      const events = await ports.commandEvents(scope);
      if (!await canUseComputer(scope)) throw new SandboxScreenError("not_found");
      return foldComputerActivity(events);
    },
    async teachingLease(scope: Scope, capability: string) {
      const { config, generation } = await requireRunning(scope, ports.ownsBot);
      const previous = verifyScreenToken(config.key, capability, now());
      if (previous?.purpose !== "relay" || previous.mode !== "control" || previous.userId !== scope.userId ||
          previous.botId !== scope.botId || previous.generation !== generation ||
          previous.ownerKey !== computerOwnerKey(config.deployment, scope.userId, scope.botId)) {
        throw new SandboxScreenError("not_found");
      }
      return { leaseId: previous.sessionId, generation, instance: previous.instance };
    },
    async captureTeaching(scope: Scope, lease: { leaseId: string; generation: number; instance: string }, capture: CaptureCommand): Promise<CaptureReply> {
      if (!settings) return { status: "unavailable" };
      if (settings.kubernetes) {
        if (!await ports.ownsBot(scope) || await ports.generation(scope) !== lease.generation) return { status: "not_found" };
        const signal = AbortSignal.timeout(5_000);
        const endpoint = await settings.kubernetes.screenTarget({ ...scope, ...lease, ownerKey: computerOwnerKey(settings.deployment, scope.userId, scope.botId) }, signal);
        if (!endpoint) return { status: "not_found" };
        const response = await request(new URL("/teach", endpoint.origin), {
          method: "POST", redirect: "error", signal,
          headers: { authorization: endpoint.authorization, "content-type": "application/json", "x-ownbot-screen-session": lease.leaseId },
          body: JSON.stringify(capture),
        }).catch(() => undefined);
        if (response?.ok) return CaptureReplySchema.parse(await response.json());
        await response?.body?.cancel().catch(() => {});
        return { status: "unavailable" };
      }
      const token = signScreenToken(settings.key, {
        ...scope, ownerKey: computerOwnerKey(settings.deployment, scope.userId, scope.botId),
        sessionId: lease.leaseId, generation: lease.generation, instance: lease.instance,
        purpose: "teach", capture, expiresAt: now() + SCREEN_TTL_MS,
      });
      try {
        const response = await request(new URL(`/computers/${scope.botId}/teach`, settings.supervisorUrl), {
          method: "POST", headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(9_000),
        });
        if (response.ok) return CaptureReplySchema.parse(await response.json());
        await response.body?.cancel();
        if (response.status === 404) return { status: "not_found" };
      } catch {
        // The upstream request can be retried without exposing capability or response details.
      }
      return { status: "unavailable" };
    },
    async protectedTeachInput(scope: Scope, lease: { leaseId: string; generation: number; instance: string }, id: string, value: string): Promise<TeachProtectedInputResult> {
      if (!settings || !await ports.ownsBot(scope)) return { status: "not_found" };
      if (settings.kubernetes) {
        if (await ports.generation(scope) !== lease.generation) return { status: "not_found" };
        const signal = AbortSignal.timeout(8_000);
        const endpoint = await settings.kubernetes.screenTarget({ ...scope, ...lease, ownerKey: computerOwnerKey(settings.deployment, scope.userId, scope.botId) }, signal);
        if (!endpoint) return { status: "not_found" };
        const sealed = sealTeachInput(desktopKey(endpoint.authorization.slice("Bearer ".length)), id, null, value);
        const response = await request(new URL("/teach/protected-input", endpoint.origin), {
          method: "POST", redirect: "error", signal,
          headers: { authorization: endpoint.authorization, "content-type": "application/json", "x-ownbot-screen-session": lease.leaseId },
          body: JSON.stringify({ id, sealed }),
        }).catch(() => undefined);
        if (response?.ok) return TeachProtectedInputResultSchema.parse(await response.json());
        await response?.body?.cancel().catch(() => {});
        return { status: response?.status === 403 ? "not_found" : "unavailable" };
      }
      const requestId = randomUUID();
      const token = signScreenToken(settings.key, {
        ...scope, ownerKey: computerOwnerKey(settings.deployment, scope.userId, scope.botId),
        sessionId: lease.leaseId, generation: lease.generation, instance: lease.instance,
        purpose: "teach-input", id, requestId, expiresAt: now() + 10_000,
      });
      try {
        const sealed = sealTeachInput(settings.key, id, requestId, value);
        const response = await request(new URL(`/computers/${scope.botId}/teach/protected-input`, settings.supervisorUrl), {
          method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ sealed }), redirect: "error", signal: AbortSignal.timeout(9_000),
        });
        if (response.ok) return TeachProtectedInputResultSchema.parse(await response.json());
        await response.body?.cancel();
        if (response.status === 404) return { status: "not_found" };
      } catch {
        // A transport failure after dispatch has an unknown outcome. Do not retry the input.
      }
      return { status: "unavailable" };
    },
    async terminal(scope: Scope) {
      const { config, generation } = await requireRunning(scope, ports.canUseTerminal ?? ports.ownsBot);
      const claims = claimsFor(scope, config, generation);
      const { instance } = await screenMode(config, { ...claims, purpose: "instance" });
      const token = signScreenToken(config.key, { ...claims, instance, purpose: "terminal" });
      const url = new URL(`/screen/${token}/terminal`, config.origin);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      return TerminalSessionSchema.parse({ url: url.href });
    },
    async listFiles(scope: Scope, path: string, signal: AbortSignal) {
      const { response } = await ownerFile(scope, "list", path, signal);
      const result = OwnerFileListSchema.safeParse(await response.json().catch(() => null));
      if (!result.success) throw new SandboxScreenError("screen_unavailable");
      return result.data;
    },
    async downloadFile(scope: Scope, path: string, signal: AbortSignal, preview = false) {
      const { response, generation } = await ownerFile(scope, "download", path, signal, preview);
      try {
        const length = response.headers.get("content-length");
        if (length === null || !/^\d+$/.test(length) || !response.body) throw new SandboxScreenError("screen_unavailable");
        const sizeBytes = Number(length);
        if (!Number.isSafeInteger(sizeBytes) || (preview && sizeBytes > WORKSPACE_PREVIEW_MAX_BYTES)) throw new SandboxScreenError("too_large");
        await ports.auditDownload(scope, generation, path);
        const filename = path.split("/").filter(Boolean).at(-1) ?? "download";
        const encoded = encodeURIComponent(filename).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
        const disposition = `attachment; filename*=UTF-8''${encoded}`;
        if (preview) return await filePreviewResponse(response.body, filename, sizeBytes, disposition);
        return new Response(response.body, { headers: {
          ...fileContentSafetyHeaders,
          "content-type": "application/octet-stream", "content-length": length,
          "content-disposition": disposition,
          "cache-control": "no-store, no-transform",
        } });
      } catch (error) {
        await response.body?.cancel().catch(() => {});
        throw error;
      }
    },
    status,
    async screenStatus(scope: Scope) {
      const panel = await status(scope);
      const result = settings && panel.state === "running" && panel.generation !== undefined
        ? await attachedView(settings, claimsFor(scope, settings, panel.generation), 400) : null;
      return { ...panel, desktopAttached: result !== null };
    },
    async workspaceRevisions(scope: Scope, signal: AbortSignal) {
      if (!await ports.ownsBot(scope)) throw new SandboxScreenError("not_found");
      if (!settings || !lifecycle?.workspaceFiles) throw new SandboxScreenError("screen_unavailable");
      const { response } = await lifecycle.workspaceFiles(scope, { action: "revisions" }, signal).catch(workspaceError);
      const revisions = WorkspaceRevisionsSchema.safeParse(await response.json().catch(() => null));
      if (!revisions.success) throw new SandboxScreenError("screen_unavailable");
      return revisions.data;
    },
    async maintain(scope: Scope, operation: ComputerMaintenance) {
      if (!await ports.ownsBot(scope)) throw new SandboxScreenError("not_found");
      if (!settings || !lifecycle?.maintain) throw new SandboxScreenError("screen_unavailable");
      await lifecycle.maintain(scope, operation).catch(workspaceError);
      return ports.panelStatus(scope);
    },
    async lifecycle(scope: Scope, action: ComputerLifecycleAction) {
      if (!await canUseComputer(scope)) throw new SandboxScreenError("not_found");
      if (!settings || !lifecycle) throw new SandboxScreenError("screen_unavailable");
      try {
        if (action === "heartbeat") await lifecycle.heartbeat(scope);
        else if (action === "stop") await lifecycle.stop(scope);
        else await lifecycle.start(scope, action);
      } catch (error) {
        if (error instanceof SandboxBusyError) throw new SandboxScreenError("busy");
        if (error instanceof SandboxUnavailableError && error.reason === "provider_private_only") throw new SandboxScreenError("provider_private_only");
        if (!await canUseComputer(scope)) throw new SandboxScreenError("not_found");
        throw new SandboxScreenError("screen_unavailable");
      }
      return ports.panelStatus(scope);
    },
    /**
     * Starts the computer in the background when a person opens a chat with a CLI bot, so the first reply
     * skips the cold start. Best effort: a busy, failing or unneeded start changes nothing for the caller.
     */
    async prewarm(scope: Scope) {
      if (!await canUseComputer(scope)) throw new SandboxScreenError("not_found");
      if (!settings || !lifecycle || !await ports.repliesNeedComputer?.(scope)) return;
      const { state } = await ports.panelStatus(scope);
      if (state !== "off" && state !== "suspended") return;
      void lifecycle.start(scope, state === "suspended" ? "wake" : "start").catch((error: unknown) => {
        if (error instanceof SandboxBusyError) return;
        logEvent({ event: "sandbox.prewarm_failed", botId: scope.botId, errorName: error instanceof Error ? error.name : "unknown" });
      });
    },
    async pendingTakeovers(userId: string) {
      if (!settings || settings.kubernetes) return { items: [] };
      const pending = SupervisorTakeoversSchema.safeParse(await supervisor(settings, "/screen-takeovers", {
        userId, purpose: "takeover-list", expiresAt: now() + 10_000,
      }));
      if (!pending.success) throw new SandboxScreenError("screen_unavailable");
      const items = await Promise.all(pending.data.items.map(async ({ botId, generation, takeoverId }) => {
        const scope = { userId, botId };
        return await canUseComputer(scope) && await ports.generation(scope) === generation ? { botId, takeoverId } : null;
      }));
      return { items: items.filter((item) => item !== null) };
    },
    async session(scope: Scope, action: ScreenAction, takeoverId?: string) {
      const { config, generation } = await requireRunning(scope);
      const claims = claimsFor(scope, config, generation);
      const { instance } = action === "view" ? {} : await screenMode(config, { ...claims, purpose: "instance" });
      const result = await screenMode(config, {
        ...claims, ...(instance ? { instance } : {}), purpose: "session", action, ...(takeoverId ? { takeoverId } : {}),
      });
      if (action !== "view") await ports.audit(scope, generation, action);
      const mode = action === "control" ? "control" : "view";
      return sessionUrl(config, { ...claims, purpose: "relay", mode, instance: result.instance }, result.takeoverId);
    },
    async viewIfAttached(scope: Scope) {
      if (!await canUseComputer(scope)) throw new SandboxScreenError("not_found");
      const generation = settings ? await ports.generation(scope) : null;
      if (!settings || generation === null) return null;
      const claims = claimsFor(scope, settings, generation);
      const result = await attachedView(settings, claims, 2_000);
      return result ? sessionUrl(settings, { ...claims, purpose: "relay", mode: "view", instance: result.instance }, result.takeoverId) : null;
    },
    async renew(scope: Scope, capability: string) {
      const { config, generation } = await requireRunning(scope);
      const previous = verifyScreenToken(config.key, capability, now());
      if (previous?.purpose !== "relay" || previous.mode !== "control" || previous.userId !== scope.userId ||
          previous.botId !== scope.botId || previous.generation !== generation ||
          previous.ownerKey !== computerOwnerKey(config.deployment, scope.userId, scope.botId)) {
        throw new SandboxScreenError("not_found");
      }
      const { mode, ...claims } = previous;
      claims.expiresAt = now() + SCREEN_TTL_MS;
      const result = await screenMode(config, { ...claims, purpose: "renew" });
      return sessionUrl(config, { ...claims, purpose: "relay", mode }, result.takeoverId);
    },
  };
}

export type SandboxScreenService = ReturnType<typeof createSandboxScreenService>;

export function sandboxScreenForDb(db: Db, mode?: "private" | "team", memberMaxBytes?: number) {
  const running = (row: Awaited<ReturnType<typeof getBotComputer>>) =>
    row?.state === "running" && (row.providerKind === "docker" || row.providerKind === "kubernetes") && row.providerRef && !row.dirty ? row.generation : null;
  async function ownsBot(scope: Scope, knownOwner?: string | null) {
    const bot = await getAccessibleBot(db, scope);
    if (!bot || bot.userId !== scope.userId || bot.archivedAt !== null) return false;
    const hostOwner = mode === "team" && !bot.memberPrivate
      ? knownOwner === undefined ? await getHostOwnerId(db) : knownOwner
      : undefined;
    return !hostOwner || hostOwner === scope.userId;
  }
  return {
    ownsBot,
    async repliesNeedComputer(scope: Scope) {
      const bot = await getAccessibleBot(db, scope);
      return Boolean(bot && !bot.memberPrivate && bot.archivedAt === null && bot.runtimeKind === "cli" && bot.provider);
    },
    ...(memberMaxBytes === undefined ? {} : {
      async uploadLimit(scope: Scope) {
        return (await getHostOwnerId(db)) === scope.userId ? Number.MAX_SAFE_INTEGER : memberMaxBytes;
      },
    }),
    ...(mode === "team" ? {
      async canUseComputer(scope: Scope) {
        const hostOwner = await getHostOwnerId(db);
        return hostOwner === scope.userId ? hasActiveBotAccess(db, scope) : ownsBot(scope, hostOwner ?? null);
      },
      canUseTerminal: ownsBot,
    } : {}),
    async generation(scope: Scope) {
      return running(await getBotComputer(db, scope));
    },
    async panelStatus(scope: Scope): Promise<ComputerPanelStatus> {
      const row = await getBotComputer(db, scope);
      if (!row || row.state === "stopped" || (row.providerKind !== "docker" && row.providerKind !== "kubernetes")) return { state: "off" };
      if (row.state === "booting" && !row.dirty) return { state: "starting" };
      if (row.state === "suspending") return { state: "suspending" };
      if (row.state === "suspended") return { state: "suspended" };
      const generation = running(row);
      if (generation !== null) return { state: "running", generation };
      return { state: row.state === "error" && row.firewallRequired && !row.dirty ? "firewall_required" : "error" };
    },
    async audit(scope: Scope, generation: number, action: Exclude<ScreenAction, "view">) {
      const actions = { control: "sandbox.screen_control", release: "sandbox.screen_release", done: "sandbox.takeover_done", skip: "sandbox.takeover_skipped" };
      await insertAuditEvent(db, {
        ...scope, initiatorKind: "person", eventType: "sandbox.screen_mode_changed",
        action: actions[action],
        intent: "write", decision: "allow", decisionSource: "user_request", carriedOut: true,
        target: { computerGeneration: String(generation), screenMode: action === "control" ? "control" : "view" },
      });
    },
    async auditTerminal({ userId, botId, generation, sessionId }: TerminalClaim, action: "open" | "close") {
      const eventType = action === "open" ? "sandbox.terminal_opened" : "sandbox.terminal_closed";
      await db.transaction(async (tx) => {
        await markTerminalWorkspacePending(tx, { userId, botId, generation });
        await insertAuditEvent(tx, {
          userId, botId, initiatorKind: "person", eventType, action: eventType,
          intent: "write", decision: "allow", decisionSource: "user_request", carriedOut: true,
          target: { computerGeneration: String(generation), terminalSessionId: sessionId },
        });
      });
    },
    async auditDownload(scope: Scope, generation: number, path: string) {
      await insertAuditEvent(db, {
        ...scope, initiatorKind: "person", eventType: "sandbox.file_downloaded", action: "sandbox.file_downloaded",
        intent: "read", decision: "allow", decisionSource: "user_request", carriedOut: true,
        target: { computerGeneration: String(generation), path },
      });
    },
    async auditScreenshot(scope: Scope, generation: number) {
      await insertAuditEvent(db, {
        ...scope, initiatorKind: "person", eventType: "action.decided", action: "sandbox.screenshot_saved",
        intent: "read", decision: "allow", decisionSource: "user_request", carriedOut: true,
        target: { computerGeneration: String(generation) },
      });
    },
    markUploadPending: (scope: Scope, generation: number) => markTerminalWorkspacePending(db, { ...scope, generation }),
    async auditUpload(scope: Scope, generation: number, path: string) {
      await db.transaction(async (tx) => {
        await markTerminalWorkspacePending(tx, { ...scope, generation });
        await insertAuditEvent(tx, {
          ...scope, initiatorKind: "person", eventType: "action.decided", action: "sandbox.file_uploaded",
          intent: "write", decision: "allow", decisionSource: "user_request", carriedOut: true,
          target: { computerGeneration: String(generation), path },
        });
      });
    },
    commandEvents: (scope: Scope) => listComputerCommandEvents(db, scope),
  };
}
