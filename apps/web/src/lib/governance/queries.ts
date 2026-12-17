import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext } from "react";
import { queryKeys } from "@ownbot/client-core";
import type { AllowToolBody, AnswerQuestionBody, ApprovalPreferences, BoundaryMode, CreateApprovalRuleBody, TeamApprovalSettings, UpdateApprovalRuleBody } from "@ownbot/contracts";
import { type AuditScope, listAudit } from "../../api/audit";
import {
  type RuleLayer,
  addApprovalRule,
  addBoundaryRule,
  answerApproval,
  getApprovalInbox,
  getApprovals,
  getBoundaries,
  getTeamApprovals,
  removeApprovalRule,
  removeBoundaryRule,
  setApprovalPreferences,
  setBoundaryMode,
  setTeamApprovals,
  updateApprovalRule,
} from "../../api/governance";
import { allowToolForBot } from "../../api/policy-rules";
import type { AuditFilters } from "../../app/routes";
import { ChangeFeedReady } from "../use-change-events";

export function useBoundaries() {
  return useQuery({ queryKey: queryKeys.boundaries, queryFn: getBoundaries });
}

/** Every Boundaries change reloads the page's data; the server's answer is what shows. */
export function useBoundaryMutations() {
  const client = useQueryClient();
  const settle = { onSettled: () => client.invalidateQueries({ queryKey: queryKeys.boundaries }) };
  return {
    setMode: useMutation({ mutationFn: (mode: BoundaryMode) => setBoundaryMode(mode), ...settle }),
    add: useMutation({ mutationFn: ({ label, expression }: { label: string; expression: string }) => addBoundaryRule(label, expression), ...settle }),
    remove: useMutation({ mutationFn: (ruleId: string) => removeBoundaryRule(ruleId), ...settle }),
  };
}

export function useTeamApprovals() {
  return useQuery({ queryKey: queryKeys.teamApprovals, queryFn: getTeamApprovals });
}

export function useApprovals() {
  return useQuery({ queryKey: queryKeys.approvals, queryFn: getApprovals });
}

/** Team settings and team rules change what members see too: both pages reload. */
export function useApprovalMutations(layer: RuleLayer) {
  const client = useQueryClient();
  const settle = {
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: queryKeys.approvals });
      await client.invalidateQueries({ queryKey: queryKeys.teamApprovals });
    },
  };
  return {
    add: useMutation({ mutationFn: (body: CreateApprovalRuleBody) => addApprovalRule(layer, body), ...settle }),
    update: useMutation({ mutationFn: ({ ruleId, body }: { ruleId: string; body: UpdateApprovalRuleBody }) => updateApprovalRule(layer, ruleId, body), ...settle }),
    remove: useMutation({ mutationFn: (ruleId: string) => removeApprovalRule(layer, ruleId), ...settle }),
    setPreferences: useMutation({ mutationFn: (changes: Partial<ApprovalPreferences>) => setApprovalPreferences(changes), ...settle }),
    setTeam: useMutation({ mutationFn: (changes: Partial<TeamApprovalSettings>) => setTeamApprovals(changes), ...settle }),
  };
}

/** "Waiting for you": refreshed while the page is open, as approvals arrive from runs. */
export function useApprovalInboxQuery() {
  const liveChanges = useContext(ChangeFeedReady);
  return useQuery({ queryKey: queryKeys.approvalInbox, queryFn: getApprovalInbox, refetchInterval: liveChanges ? 30_000 : 5_000 });
}

export function useApprovalInbox() {
  const client = useQueryClient();
  const inbox = useApprovalInboxQuery();
  const answer = useMutation({
    mutationFn: (input: { interruptId: string } & ({ approved: boolean; liveHandOff?: true } | { questionAnswer: AnswerQuestionBody })) =>
      answerApproval(input.interruptId, "questionAnswer" in input ? input.questionAnswer
        : input.liveHandOff ? { doneByPerson: input.approved } : { approved: input.approved }),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.approvalInbox }),
  });
  /** "Always allow" from the inbox: the bot's allow rule, saved before the answer is sent. */
  const allowTool = ({ botId, tool, interruptId, providerTool }: AllowToolBody & { botId: string }) =>
    allowToolForBot(botId, tool, interruptId, providerTool);
  return { inbox, answer, allowTool };
}

export function useAuditTrail(scope: AuditScope, filters: AuditFilters) {
  return useInfiniteQuery({
    queryKey: queryKeys.audit(scope, { ...filters }),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => listAudit(scope, { ...filters, limit: 50, cursor: pageParam }),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}
