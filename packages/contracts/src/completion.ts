type Completion = "open" | "proposed_done" | "done";
type CompletionAction = "bot_proposes" | "person_confirms";

/** A bot can submit a result for review. A person can confirm a submitted result. */
export function completionAfter(current: "open", action: "bot_proposes"): "proposed_done";
export function completionAfter(current: "proposed_done", action: "person_confirms"): "done";
export function completionAfter(current: Completion, action: CompletionAction): Completion;
export function completionAfter(current: Completion, action: CompletionAction): Completion {
  if (current === "open" && action === "bot_proposes") return "proposed_done";
  if (current === "proposed_done" && action === "person_confirms") return "done";
  return current;
}
