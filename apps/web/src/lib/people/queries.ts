import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import { useBotList } from "../bots/queries";
import {
  changePersonAccess, createInvitation, getPersonAccess, getPersonSessions, listInvitations, listMcpServers,
  revokeInvitation, revokePersonSession,
} from "./management";

const INVITATION_POLL_MS = 4_000;
type PendingInvitations = Awaited<ReturnType<typeof listInvitations>>;

export function useInvitations() {
  const queries = useQueryClient();
  const invitations = useQuery({
    queryKey: queryKeys.hostInvitations,
    queryFn: listInvitations,
    refetchInterval: (query) => query.state.data?.length ? INVITATION_POLL_MS : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
  const previousInvitations = useRef<PendingInvitations | undefined>(undefined);
  useEffect(() => {
    if (!invitations.data) return;
    const previous = previousInvitations.current;
    previousInvitations.current = invitations.data;
    const activeIds = new Set(invitations.data.map(({ id }) => id));
    // An accepted invitation disappears from this list in the same transaction that grants membership.
    if (previous?.some(({ id }) => !activeIds.has(id))) {
      void queries.invalidateQueries({ queryKey: queryKeys.people });
    }
  }, [invitations.data, queries]);

  const create = useMutation({
    mutationFn: ({ email, role }: { email: string; role: "admin" | "member" }) => createInvitation(email, role),
    async onSuccess({ id, email, role, expiresAt }) {
      await queries.cancelQueries({ queryKey: queryKeys.hostInvitations });
      queries.setQueryData<PendingInvitations>(queryKeys.hostInvitations, (current) => [
        { id, email, role, expiresAt },
        ...(current?.filter((invitation) => invitation.id !== id) ?? []),
      ]);
      void queries.invalidateQueries({ queryKey: queryKeys.hostInvitations });
    },
  });
  const revoke = useMutation({
    mutationFn: revokeInvitation,
    onSuccess: () => queries.invalidateQueries({ queryKey: queryKeys.hostInvitations }),
  });
  return { invitations, create, revoke };
}

export function usePersonAccess(personId: string) {
  const queries = useQueryClient();
  const bots = useBotList();
  const servers = useQuery({ queryKey: queryKeys.mcpServers, queryFn: listMcpServers });
  const queryKey = queryKeys.personAccess(personId);
  const access = useQuery({ queryKey, queryFn: () => getPersonAccess(personId) });
  const change = useMutation({
    mutationFn: (change: Parameters<typeof changePersonAccess>[1]) => changePersonAccess(personId, change),
    onSuccess: () => queries.invalidateQueries({ queryKey }),
  });
  return { bots, servers, access, change, isError: bots.isError || servers.isError || access.isError || change.isError };
}

export function usePersonSessions(personId: string) {
  const queries = useQueryClient();
  const queryKey = queryKeys.personSessions(personId);
  const sessions = useQuery({ queryKey, queryFn: () => getPersonSessions(personId) });
  const revoke = useMutation({
    mutationFn: ({ id, kind }: { id: string; kind: "browser" | "device" }) => revokePersonSession(personId, kind, id),
    onSuccess: () => queries.invalidateQueries({ queryKey }),
  });
  return { sessions, revoke, isError: sessions.isError || revoke.isError };
}
