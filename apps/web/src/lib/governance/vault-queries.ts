import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type AnswerSecretBody } from "@ownbot/contracts";
import { queryKeys } from "@ownbot/client-core";
import { answerSecretRequest, getSecretRequests, getVault } from "../../api/vault";
import { useFeedQueryOptions } from "../feed-query";

export { deleteConfiguredMcpSecret, deleteVaultKey, updateVaultKey } from "../../api/vault";
export { rotateSecret } from "../../api/secrets";

export function useVault() {
  return useQuery({ queryKey: ["vault", "metadata"], queryFn: getVault });
}

export function useSecretRequests() {
  const client = useQueryClient();
  const { data } = useQuery({ queryKey: queryKeys.vaultRequests, queryFn: getSecretRequests, ...useFeedQueryOptions() });
  return {
    requests: data ?? [],
    async answer(id: string, body: AnswerSecretBody) {
      try {
        await answerSecretRequest(id, body);
      } finally {
        await client.invalidateQueries({ queryKey: queryKeys.vaultRequests });
      }
    },
  };
}
