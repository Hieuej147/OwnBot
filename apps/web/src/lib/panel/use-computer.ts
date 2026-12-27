// Adapted from Rakazo (apps/web/src/pages/shell/use-computer.tsx), Apache-2.0. Modified by OwnBot contributors.
import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ComputerLifecycleAction, PendingTakeovers, ScreenAction, ScreenSession } from "@ownbot/contracts";
import { ApiError } from "../../api/client";
import { postComputerAction, postScreenAction, refreshScreen, viewScreenIfAttached } from "../../api/sandbox-screen";
import { computerScreenStatusKey, computerStatusKey, pendingTakeoversKey, useComputerScreenStatus, usePendingTakeovers } from "./computer-queries";

const REFRESH_MARGIN_MS = 15_000;
const HEARTBEAT_MS = 60_000;
type LifecycleAction = Exclude<ComputerLifecycleAction, "heartbeat">;

export function useComputer(botId: string) {
  const status = useComputerScreenStatus(botId);
  const pending = usePendingTakeovers();
  const client = useQueryClient();
  const [connection, setConnection] = useState<{ scope: string; session: ScreenSession } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lifecycleRequest = useRef<{ botId: string; action: LifecycleAction } | null>(null);
  const [lifecycle, setLifecycle] = useState<{ botId: string; action?: LifecycleAction; error?: string } | null>(null);
  const active = useRef(false);
  const inFlight = useRef<symbol | null>(null);
  const running = !status.isError && status.data?.state === "running";
  const scope = running ? JSON.stringify([botId, status.data?.generation]) : null;
  const session = connection?.scope === scope ? connection.session : null;
  const activeScope = useRef(scope);
  activeScope.current = scope;
  const activeSession = useRef(session);
  activeSession.current = session;
  const generation = status.data?.generation;
  const desktopAttached = status.data?.desktopAttached;
  const lifecycleState = lifecycle?.botId === botId ? lifecycle : null;

  async function manage(action: LifecycleAction) {
    if (lifecycleRequest.current?.botId === botId) return;
    const request = { botId, action };
    lifecycleRequest.current = request;
    setLifecycle(request);
    const queryKey = computerStatusKey(botId);
    try {
      const result = await postComputerAction(botId, action);
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, result);
      client.setQueryData(computerScreenStatusKey(botId), (previous: typeof status.data) => ({ ...result,
        ...(previous && result.state === "running" && previous.generation === result.generation
          ? { desktopAttached: previous.desktopAttached } : {}),
      }));
      if (active.current && lifecycleRequest.current === request) setLifecycle(null);
    } catch (error) {
      const code = error instanceof ApiError && error.status === 409 ? (error.body as { error?: string } | null)?.error : undefined;
      if (active.current && lifecycleRequest.current === request) setLifecycle({ botId, error: code === "provider_private_only"
        ? "This provider or sign-in method requires Private Computer mode."
        : code === "busy"
        ? action === "stop"
          ? "The bot is using the computer. Stop the run in the chat first. Close any open computer terminal."
          : "The computer is busy. Try again when the current operation finishes."
        : action === "stop" ? "Could not stop the computer." : "Could not start the computer." });
    } finally {
      void client.invalidateQueries({ queryKey });
      if (lifecycleRequest.current === request) lifecycleRequest.current = null;
    }
  }

  useEffect(() => {
    if (!running || lifecycleState?.action === "stop") return;
    let heartbeat: AbortController | undefined;
    let interval: ReturnType<typeof setInterval> | undefined;
    function syncVisibility() {
      heartbeat?.abort();
      clearInterval(interval);
      if (document.visibilityState !== "visible") return;
      const controller = new AbortController();
      heartbeat = controller;
      const ping = () => { void postComputerAction(botId, "heartbeat", controller.signal).catch(() => {}); };
      ping();
      interval = setInterval(ping, HEARTBEAT_MS);
    }
    document.addEventListener("visibilitychange", syncVisibility);
    syncVisibility();
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      heartbeat?.abort();
      clearInterval(interval);
    };
  }, [botId, running, lifecycleState?.action]);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      inFlight.current = null;
    };
  }, []);

  const request = useCallback(async (action: ScreenAction | "refresh" | "preview", current?: ScreenSession, takeoverId?: string) => {
    if (!scope || activeScope.current !== scope || inFlight.current || (action === "preview" && activeSession.current)) return;
    const id = Symbol(action);
    inFlight.current = id;
    setBusy(true);
    setError(null);
    const canCommit = () => active.current && inFlight.current === id && activeScope.current === scope;
    const saveSession = (session: ScreenSession | null) => {
      setConnection(session && { scope, session });
      if (!session) client.setQueryData(computerScreenStatusKey(botId), (previous: typeof status.data) =>
        previous && previous.generation === generation ? { ...previous, desktopAttached: false } : previous);
    };
    if (import.meta.env.DEV) performance.mark("ownbot.screen.session-request");
    try {
      const next = action === "refresh" && current ? await refreshScreen(botId, current)
        : action === "refresh" || action === "preview" ? await viewScreenIfAttached(botId)
        : await postScreenAction(botId, action, takeoverId);
      if (canCommit()) {
        if (import.meta.env.DEV) performance.mark("ownbot.screen.session-response");
        saveSession(next);
      }
      if (action === "done" || action === "skip") {
        client.setQueryData<PendingTakeovers>(pendingTakeoversKey, (data) => data && {
          items: data.items.filter((item) => item.botId !== botId || item.takeoverId !== takeoverId),
        });
      }
      return canCommit() ? next ?? undefined : undefined;
    } catch (error) {
      if (!canCommit()) return;
      if (error instanceof ApiError && typeof error.body === "object" && error.body !== null &&
          "error" in error.body && error.body.error === "kubernetes_takeover_unavailable") {
        setError("Agent-requested desktop takeover is unavailable on Kubernetes.");
        return;
      }
      if (action === "refresh" && current?.mode === "control") {
        try {
          const view = await viewScreenIfAttached(botId);
          if (canCommit()) {
            saveSession(view);
            if (view) setError("Control ended. Take control to resume using the screen.");
          }
        } catch {
          if (canCommit()) {
            setConnection(null);
            setError("Could not reconnect to the computer screen.");
          }
        }
      } else {
        if (action === "refresh") setConnection(null);
        setError(action === "view" || action === "refresh" || action === "preview"
          ? "Could not connect to the computer screen."
          : "Could not complete that action. Try again.");
      }
    } finally {
      if (inFlight.current === id) {
        inFlight.current = null;
        if (active.current) setBusy(false);
      }
      if (action === "done" || action === "skip") {
        void client.invalidateQueries({ queryKey: pendingTakeoversKey });
      }
    }
  }, [botId, client, generation, scope]);

  useEffect(() => {
    setBusy(false);
    setConnection(null);
    setError(null);
    return () => { inFlight.current = null; };
  }, [scope]);

  useEffect(() => {
    if (!scope || !desktopAttached) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || activeSession.current) return;
      if (import.meta.env.DEV) performance.mark("ownbot.screen.status-running");
      void request("preview");
    });
    return () => { cancelled = true; };
  }, [scope, desktopAttached, status.dataUpdatedAt, request]);

  useEffect(() => {
    if (!session || !running || busy) return;
    const timer = setTimeout(() => void request("refresh", session),
      Math.max(0, Date.parse(session.expiresAt) - Date.now() - REFRESH_MARGIN_MS));
    return () => clearTimeout(timer);
  }, [session, running, busy, request]);

  return {
    status: lifecycleState?.action === "start" || lifecycleState?.action === "wake"
      ? "starting" as const : status.isError ? "load_error" as const : status.data?.state,
    session, error, busy, generation, desktopOff: running && desktopAttached === false,
    lifecycle: lifecycleState,
    manage,
    takeoverId: pending.data?.items.find((item) => item.botId === botId)?.takeoverId,
    answer: (action: ScreenAction, takeoverId?: string) => void request(action, undefined, takeoverId),
    openScreen: () => { void request("view"); },
    takeControl: () => request("control"),
    releaseControl: () => request("release"),
    retry: () => {
      if (running) void request("refresh", session ?? undefined);
      else void client.invalidateQueries({ queryKey: computerStatusKey(botId) });
    },
  };
}
