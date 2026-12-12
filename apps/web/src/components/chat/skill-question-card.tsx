import { queryKeys } from "@ownbot/client-core";
import type { SkillQuestion } from "@ownbot/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { answerSkillQuestion } from "../../lib/skill-learning/queries";
import { skillQueries } from "../../lib/skills";
import { Button } from "../ui/button";

export default function SkillQuestionCard({ question, canSave, threadId }: {
  question: SkillQuestion; canSave: boolean; threadId: string;
}) {
  const client = useQueryClient();
  const answer = useMutation({
    mutationFn: (decision: "save" | "dismiss") => answerSkillQuestion(threadId, question.id, decision),
    onSuccess: async (updated) => {
      await client.invalidateQueries({ queryKey: queryKeys.threadMessages(threadId) });
      if (updated.status === "saved") {
        await client.invalidateQueries({ queryKey: skillQueries });
      }
    },
  });
  const { draft, kind } = question;
  const status = answer.data?.status ?? question.status;
  const heading = status === "saved" ? (kind === "create" ? "Skill created" : "Skill updated")
    : status === "dismissed" ? "Skill draft dismissed" : kind === "create" ? "Save this skill?" : "Update this skill?";

  return (
    <section className="my-3 w-full max-w-lg space-y-3 rounded-xl border bg-card p-4 text-sm text-card-foreground" aria-label={heading}>
      <details open={status === "pending"}>
        <summary className="cursor-pointer font-medium">{heading} <span className="break-words text-muted-foreground">{draft.name}</span></summary>
        <p className="mt-2 break-words">{draft.description}</p>
        <div className="mt-3 space-y-2 break-words">
          <p><strong>When to use</strong><br />{draft.whenToUse}</p>
          <ol className="list-decimal space-y-1 pl-5">{draft.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
          {draft.checks.length > 0 && <><strong>Checks</strong><ul className="list-disc pl-5">{draft.checks.map((check, index) => <li key={index}>{check}</li>)}</ul></>}
          {draft.askFirst.length > 0 && <><strong>Ask first</strong><ul className="list-disc pl-5">{draft.askFirst.map((condition, index) => <li key={index}>{condition}</li>)}</ul></>}
        </div>
      </details>
      {status === "pending" && <div className="flex flex-wrap gap-2">
        {canSave && <Button size="sm" disabled={answer.isPending} onClick={() => answer.mutate("save")}>{kind === "update" ? "Update" : "Save"}</Button>}
        <Button size="sm" variant="ghost" disabled={answer.isPending} onClick={() => answer.mutate("dismiss")}>Dismiss</Button>
      </div>}
      {answer.isError && <p role="alert">Could not apply your decision.</p>}
    </section>
  );
}
