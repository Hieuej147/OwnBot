import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { deleteRoutine, listRoutines, runRoutineNow, toggleRoutine } from "../../api/routines";

const key = ["routines"] as const;

/** Loads routines that post requests in this group. */
export function useGroupRoutines(channelId: string) {
  const client = useQueryClient();
  const list = useQuery({ queryKey: key, queryFn: listRoutines, select: (rows) => rows.filter((row) => row.channelId === channelId) });
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const toggle = useMutation({ mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => toggleRoutine(id, enabled), onSuccess: refresh });
  const remove = useMutation({ mutationFn: deleteRoutine, onSuccess: refresh });
  const runNow = useMutation({ mutationFn: runRoutineNow });
  return { list, toggle, remove, runNow, refresh };
}
