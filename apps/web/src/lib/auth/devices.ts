import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listDevices } from "../../api/devices";

export { createDevice, revokeDevice } from "../../api/devices";

export function useDevices(userId: string) {
  const client = useQueryClient();
  const queryKey = ["devices", userId];
  const devices = useQuery({ queryKey, queryFn: listDevices });
  return { devices, refresh: () => client.invalidateQueries({ queryKey }) };
}
