import { useAuiState, type ReasoningMessagePartProps } from "@assistant-ui/react";
import { reasoningFlags, reasoningLine } from "@ownbot/client-core";
import MarkdownText from "./markdown-text";
import { ToolLine } from "./tool-line";

export function Reasoning(part: ReasoningMessagePartProps) {
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  const { interrupted, truncated } = reasoningFlags(part, threadId);
  const { label, running } = reasoningLine(part, part.status, interrupted);
  return <ToolLine label={label} icon="brain" running={running} data-reasoning="">
    <div className="min-w-0 break-words">
      <MarkdownText smooth={running} images="link" />
      {truncated && <p className="mt-1 text-xs">truncated</p>}
    </div>
  </ToolLine>;
}
