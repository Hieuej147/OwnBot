import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { listPolicyRules, revokePolicyRule } from "../../api/policy-rules";

export function usePermissions(botId: string) {
  const client = useQueryClient();
  const key = ["bot-policy-rules", botId] as const;
  const rules = useQuery({ queryKey: key, queryFn: () => listPolicyRules(botId) });
  const revoke = useMutation({ mutationFn: (id: string) => revokePolicyRule(botId, id), onSuccess: () => client.invalidateQueries({ queryKey: key }) });
  return { rules, revoke };
}
