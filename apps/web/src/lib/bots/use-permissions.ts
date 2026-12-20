import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import { allowToolForBot, listPolicyRules, revokePolicyRule } from "../../api/policy-rules";

export function usePermissions(botId: string) {
  const client = useQueryClient();
  const key = ["bot-policy-rules", botId] as const;
  const rules = useQuery({ queryKey: key, queryFn: () => listPolicyRules(botId) });
  const refresh = () => Promise.all([
    client.invalidateQueries({ queryKey: key }),
    client.invalidateQueries({ queryKey: queryKeys.approvals }),
  ]);
  const revoke = useMutation({ mutationFn: (id: string) => revokePolicyRule(botId, id), onSuccess: refresh });
  const commands = useMutation({
    async mutationFn(ruleIds: readonly string[]) {
      if (ruleIds.length === 0) return allowToolForBot(botId, "run_command");
      for (const id of ruleIds) await revokePolicyRule(botId, id);
    },
    onSettled: refresh,
  });
  return { rules, revoke, commands };
}
