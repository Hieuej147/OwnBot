import type { PendingTakeovers } from "@ownbot/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { foregroundRequest } from "../api/host";
import { useSession } from "../session/session";
import { useSessionServices } from "../session/session-root";
import { changeComputer, lifecycleFailure, listWorkspace, openScreen, readActivity, readComputer, readTakeovers, renewScreen, viewScreenIfAttached } from "./api";
import { createScreenSession, type ScreenState } from "./screen-session";

/** Only while the computer screen is open. */
const POLL_MS = 4_000;
const HEARTBEAT_MS = 60_000;
const statusKey = (botId: string) => ["mobile", "computer", botId] as const;
const takeoversKey = ["mobile", "takeovers"] as const;
const closed: ScreenState = { busy: false };
const noSubscription = () => () => {};
const noScreen = () => closed;

export function useComputer(botId: string) {
  const { request, foreground } = useSession();
  const client = useQueryClient();
  const query = useQuery({ queryKey: statusKey(botId), enabled: !!foreground, refetchInterval: POLL_MS, retry: false, queryFn: ({ signal }) => readComputer(request, botId, signal) });
  const takeovers = useQuery({ queryKey: takeoversKey, enabled: !!foreground, refetchInterval: POLL_MS, retry: false, queryFn: ({ signal }) => readTakeovers(request, signal) });
  const [changing, setChanging] = useState<"start" | "wake" | "stop">();
  const [failure, setFailure] = useState<string>();
  const running = !query.isError && query.data?.state === "running";
  const generation = query.data?.generation;

  const screen = useMemo(() => {
    if (!running || !foreground || foreground.aborted) return undefined;
    const scoped = foregroundRequest(request, foreground);
    return createScreenSession({
      open: (action, takeoverId) => openScreen(scoped, botId, action, takeoverId),
      viewIfAttached: () => viewScreenIfAttached(scoped, botId),
      renew: (session) => renewScreen(scoped, botId, session), now: () => Date.now(),
      later(callback, ms) { const timer = setTimeout(callback, ms); return () => clearTimeout(timer); },
    });
    // A new generation has its own screen session and refresh timer.
  }, [botId, foreground, generation, request, running]);
  const desktopAttached = query.data?.desktopAttached;
  useEffect(() => {
    return () => screen?.close();
  }, [screen]);
  useEffect(() => {
    void screen?.preview(desktopAttached);
  }, [screen, desktopAttached, query.dataUpdatedAt]);
  useEffect(() => {
    if (!running || !foreground || changing === "stop") return;
    const scoped = foregroundRequest(request, foreground);
    const ping = () => { void changeComputer(scoped, botId, "heartbeat").catch(() => undefined); };
    ping();
    const timer = setInterval(ping, HEARTBEAT_MS);
    return () => clearInterval(timer);
  }, [botId, changing, foreground, request, running]);
  const view = useSyncExternalStore(screen?.subscribe ?? noSubscription, screen?.snapshot ?? noScreen);
  const takeoverId = takeovers.data?.items.find((item) => item.botId === botId)?.takeoverId;

  return {
    state: changing === "stop" ? "suspending" as const : changing ? "starting" as const : query.isError ? "load_error" as const : query.data?.state,
    desktopOff: running && !view.session && (desktopAttached === false || view.desktopOff === true),
    view, takeoverId, failure, changing: !!changing, screen, refetch: () => { void query.refetch(); },
    async change(action: "start" | "wake" | "stop") {
      if (changing) return;
      setChanging(action);
      setFailure(undefined);
      try {
        const next = await changeComputer(request, botId, action);
        await client.cancelQueries({ queryKey: statusKey(botId) });
        client.setQueryData(statusKey(botId), next);
      } catch (error) { setFailure(lifecycleFailure(error, action)); }
      finally { setChanging(undefined); void query.refetch(); }
    },
    async answer(action: "done" | "skip") {
      if (!screen || !takeoverId || !await screen.act(action, takeoverId)) return;
      client.setQueryData<PendingTakeovers>(takeoversKey, (data) => data && { items: data.items.filter((item) => item.takeoverId !== takeoverId) });
      void takeovers.refetch();
    },
  };
}

export function useWorkspace(botId: string, path: string) {
  const { request, foreground } = useSession();
  return useQuery({ queryKey: ["mobile", "workspace", botId, path], enabled: !!foreground, retry: false, refetchOnMount: "always",
    queryFn: ({ signal }) => listWorkspace(request, botId, path, signal) });
}

export function useComputerActivity(botId: string) {
  const { request, foreground } = useSession();
  const { changes } = useSessionServices();
  const query = useQuery({ queryKey: ["mobile", "computer-activity", botId], enabled: !!foreground, retry: false, refetchOnMount: "always",
    queryFn: ({ signal }) => readActivity(request, botId, signal) });
  const { refetch } = query;
  const update = useCallback(() => { void refetch(); }, [refetch]);
  useEffect(() => changes.subscribe((change) => {
    if (change.topic === "ready" || (change.topic === "computer-activity" && change.id === botId)) update();
  }), [botId, changes, update]);
  return query;
}
