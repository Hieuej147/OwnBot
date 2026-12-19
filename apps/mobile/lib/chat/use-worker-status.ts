import { WorkerStatusSchema } from "@ownbot/contracts";
import { workerWaitingNotice } from "@ownbot/client-core";
import { useQuery } from "@tanstack/react-query";
import { foregroundRequest, type HostRequest } from "../api/host";
import { HostResponseError, hostJson } from "../api/json";

export function useWorkerWaitingNotice(waiting: boolean, request: HostRequest, foreground: AbortSignal | undefined) {
  const active = waiting && !!foreground && !foreground.aborted;
  const status = useQuery({
    queryKey: ["mobile", "worker-status"],
    enabled: active,
    queryFn: ({ signal }) => hostJson(foregroundRequest(request, foreground!), "/api/worker-status", WorkerStatusSchema, { signal }),
    refetchInterval: (query) => query.state.error instanceof HostResponseError &&
      [403, 404].includes(query.state.error.status) ? false : 5_000,
    retry: false,
  });
  return active && !status.isError ? workerWaitingNotice(status.data) : undefined;
}
