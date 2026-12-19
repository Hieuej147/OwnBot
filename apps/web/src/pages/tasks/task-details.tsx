import { useAuiState } from "@assistant-ui/react";
import { useMemo } from "react";
import { latestTaskPlan } from "@ownbot/client-core";
import type { TaskDetail } from "@ownbot/contracts";
import { PlanCard } from "../../components/chat/plan-card";
import { artifactContentUrl } from "../../lib/chat/artifacts";
import { useChatHistory } from "../../lib/threads/queries";

export function TaskDetails({ task, updates, resources }: TaskDetail) {
  const history = useChatHistory(task.threadId, true);
  const messages = useAuiState(({ thread }) => thread.messages);
  const plan = useMemo(() => latestTaskPlan(messages), [messages])
    ?? history.data?.messages.slice().reverse().find((message) => message.plan)?.plan;
  const files = new Map(resources.map((file) => [file.artifactId, file] as const));
  for (const message of history.data?.messages ?? []) {
    for (const file of message.attachments ?? []) files.set(file.artifactId, file);
  }

  return <div className="space-y-5 text-sm">
    <section><h3 className="font-semibold">Summary</h3><p className="mt-1 whitespace-pre-wrap break-words">{task.summary ?? task.brief}</p></section>
    {plan ? <PlanCard plan={plan} running={!!task.activeRunId} /> : <section>
      <h3 className="font-semibold">Plan</h3><p className="text-muted-foreground">No plan yet.</p>
    </section>}
    <section><h3 className="font-semibold">Updates</h3>
      {updates.length ? <ul className="mt-1 grid gap-2">{updates.map((update) =>
        <li key={update.id} className="whitespace-pre-wrap break-words">{update.text}</li>)}</ul> : <p className="text-muted-foreground">No updates yet.</p>}
    </section>
    <section><h3 className="font-semibold">Files</h3>
      {files.size ? <ul className="mt-1 grid gap-2">{[...files.values()].map((file) => <li key={file.artifactId}>
        <a href={artifactContentUrl(file.artifactId)} className="break-all underline">{file.name}</a>
      </li>)}</ul> : <p className="text-muted-foreground">No files yet.</p>}
    </section>
  </div>;
}
