export { discardTeaching, getTeaching, getTeachingCapabilities, saveTeaching, sendTeachingProtectedInput, startTeaching, stopTeaching, testTeaching } from "../../api/teach-task";

import { ApiError } from "../../api/client";

const errors: Record<string, string> = {
  not_found: "This teaching session or screen control has ended.",
  busy: "The computer or a teaching session is busy. Try again when it finishes.",
  empty_recording: "No steps were captured. Start again and demonstrate the task on the computer.",
  teach_unavailable: "Teaching is unavailable for this computer or bot provider.",
  screen_unavailable: "Could not connect to the computer screen.",
  draft_failed: "The provider could not create a draft. Choose Stop teaching to retry.",
  skill_save_refused: "Your policy did not allow saving this skill.",
  protected_input_refused: "Your policy did not allow sending protected input.",
  protected_field_required: "Focus a password or verification code field on the secure website, then try again.",
  skill_slug_taken: "A skill already has this name. Choose a different name.",
  bot_skill_limit: "This bot has reached its skill limit.",
  skill_limit: "Your skill library has reached its limit.",
};

export function teachingErrorCode(error: unknown) {
  const body = error instanceof ApiError ? error.body : undefined;
  return body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : "";
}

export function teachingError(error: unknown, fallback: string) {
  return errors[teachingErrorCode(error)] ?? fallback;
}

export const teachingKey = (botId: string) => ["teach-task", botId] as const;
