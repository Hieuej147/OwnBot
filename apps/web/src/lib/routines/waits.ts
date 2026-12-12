import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { cancelWait, listWaits } from "../../api/routines";

const key = ["bot-waits"] as const;

/** A bot's open waits: requests it stopped until one of its routines runs. */
export function useBotWaits(botId: string) {
  const client = useQueryClient();
  const list = useQuery({ queryKey: key, queryFn: listWaits, select: (rows) => rows.filter((row) => row.botId === botId) });
  const cancel = useMutation({ mutationFn: cancelWait, onSuccess: () => client.invalidateQueries({ queryKey: key }) });
  return { list, cancel };
}
