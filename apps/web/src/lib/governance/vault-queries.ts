import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type AnswerSecretBody } from "@ownbot/contracts";
import { answerSecretRequest, getSecretRequests, getVault } from "../../api/vault";

export { deleteConfiguredMcpSecret, deleteVaultKey, updateVaultKey } from "../../api/vault";
export { rotateSecret } from "../../api/secrets";

const requestKey = ["vault", "requests"] as const;

export function useVault() {
  return useQuery({ queryKey: ["vault", "metadata"], queryFn: getVault });
}

export function useSecretRequests() {
  const client = useQueryClient();
  const { data } = useQuery({ queryKey: requestKey, queryFn: getSecretRequests, refetchInterval: 5_000, refetchIntervalInBackground: false });
  return {
    requests: data ?? [],
    async answer(id: string, body: AnswerSecretBody) {
      try {
        await answerSecretRequest(id, body);
      } finally {
        await client.invalidateQueries({ queryKey: requestKey });
      }
    },
  };
}
