import { useQuery } from "@tanstack/react-query";
import { loadVoiceStatus } from "../../api/voice";

export const voiceStatusKey = ["voice", "status"] as const;
export const useVoiceStatus = (poll = false) => useQuery({
  queryKey: voiceStatusKey, queryFn: loadVoiceStatus, staleTime: 30_000, retry: false,
  refetchInterval: poll ? 5_000 : false,
});
export { loadVoiceSettings, removeVoiceSettings, saveVoiceSettings, testVoiceSettings } from "../../api/voice";
