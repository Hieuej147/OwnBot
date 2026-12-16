import { queryKeys } from "@ownbot/client-core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { foregroundRequest } from "../api/host";
import { useSession } from "../session/session";
import { confirmRoutineCompletion, getApprovalInbox, getSecretRequests, listRoutineCompletions } from "./api";

export function useApprovalInbox() {
  const { request, foreground } = useSession();
  return useQuery({
    queryKey: queryKeys.approvalInbox, enabled: !!foreground && !foreground.aborted, retry: false, staleTime: Infinity,
    queryFn({ signal }) {
      if (!foreground) throw new Error("The app is in the background.");
      return getApprovalInbox(foregroundRequest(request, foreground), signal);
    },
  });
}

export function useSecretRequests() {
  const { request, foreground } = useSession();
  return useQuery({
    queryKey: queryKeys.vaultRequests, enabled: !!foreground && !foreground.aborted, retry: false, staleTime: Infinity,
    queryFn({ signal }) {
      if (!foreground) throw new Error("The app is in the background.");
      return getSecretRequests(foregroundRequest(request, foreground), signal);
    },
  });
}
export function useRoutineCompletions() {
  const { request, foreground } = useSession();
  const client = useQueryClient();
  const pending = useQuery({ queryKey: queryKeys.routineCompletions, enabled: !!foreground && !foreground.aborted, retry: false,
    queryFn: ({ signal }) => {
      if (!foreground) throw new Error("The app is in the background.");
      return listRoutineCompletions(foregroundRequest(request, foreground), signal);
    },
  });
  const confirm = useMutation({
    mutationFn: (id: string) => {
      if (!foreground || foreground.aborted) throw new Error("The app is in the background.");
      return confirmRoutineCompletion(foregroundRequest(request, foreground), id);
    },
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.routineCompletions }),
  });
  return { pending, confirm };
}

export function useExpiryClock(items: readonly { expiresAt?: string | undefined }[]) {
  const { foreground } = useSession();
  const [, tick] = useState(0);
  const now = Date.now();
  const next = items.reduce((earliest, item) => {
    const expiry = item.expiresAt === undefined ? Infinity : Date.parse(item.expiresAt);
    return expiry > now ? Math.min(earliest, expiry) : earliest;
  }, Infinity);
  useEffect(() => {
    if (!foreground || foreground.aborted || !Number.isFinite(next)) return;
    const timer = setTimeout(() => tick((value) => value + 1), Math.min(2_147_483_647, Math.max(0, next - Date.now())));
    const clear = () => clearTimeout(timer);
    foreground.addEventListener("abort", clear, { once: true });
    return () => { clear(); foreground.removeEventListener("abort", clear); };
  }, [foreground, next]);
  return now;
}
