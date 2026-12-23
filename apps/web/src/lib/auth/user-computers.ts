import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { listUserComputers, removeUserComputer, setUserComputerCommandPreference, userComputerGrant } from "../../api/user-computers";


export function useUserComputers(userId: string) {
  const queryKey = ["user-computers", userId];
  const client = useQueryClient();
  return {
    computers: useQuery({ queryKey, queryFn: listUserComputers, refetchInterval: 5_000 }),
    remove: useMutation({
      mutationFn: removeUserComputer,
      onSuccess: async () => {
        await Promise.all([client.invalidateQueries({ queryKey }), client.invalidateQueries({ queryKey: ["devices", userId] })]);
      },
    }),
  };
}

export function useUserComputerGrant(userId: string | undefined, botId: string) {
  const client = useQueryClient();
  const queryKey = ["user-computer-grant", userId, botId];
  return {
    grant: useQuery({ queryKey, queryFn: () => userComputerGrant(botId), enabled: Boolean(userId), retry: false }),
    updateCommands: useMutation({
      mutationFn: (runWithoutAsking: boolean) => setUserComputerCommandPreference(botId, runWithoutAsking),
      onSuccess: (grant) => client.setQueryData(queryKey, grant),
    }),
    update: useMutation({
      mutationFn: (enabled: boolean) => userComputerGrant(botId, enabled),
      onSuccess: (grant) => client.setQueryData(queryKey, grant),
    }),
  };
}
