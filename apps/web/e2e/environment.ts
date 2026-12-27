export const E2E_DATABASE_NAME = "ownbot_e2e";
export const LOOPBACK = "127.0.0.1";
export const HOLD_CHAT_QUEUE_TURN = "Hold this queue turn";
export const RELEASE_CHAT_QUEUE_TURN = "Release this queue turn";
export const RICH_UI_PROMPT = "Compare these plans and show signups over time";
export const STREAM_RICH_UI_PROMPT = "Compare these plans while you work";
export const RICH_UI_TEXT = "The Basic plan costs less. Tuesday had the most signups.";
export const TRACE_PROMPT = "Show the sample browsing trace";
export const TRACE_REPLY = "The sample browsing trace is complete.";
export const APPROVAL_PROMPT = "Ask to run the sample command";
export const ASK_PROMPT = "Ask me which colour";
export const NATIVE_ASK_PROMPT = "Ask me which colours to use";
export const HOLD_NATIVE_ANSWER_PROMPT = `Hold the reply after asking: ${NATIVE_ASK_PROMPT}`;
export const CONFIRM_PROMPT = "Ask me to confirm publishing the draft";
export const VAULT_PROMPT = "Check inventory using the protected API";
export const VAULT_ORIGIN = "https://inventory-api.example.test:8443";
export const VAULT_PATH = "/inventory";
export const VAULT_VALUE = "fixture-only-inventory-key";
export const VAULT_REPLY = "Inventory check finished.";
/** Start of the setup message a bot made in the UI gets first (apps/server bot-welcome.ts). */
export const WELCOME_SETUP = "This private setup is for your first interaction.";
export const WELCOME_GREETING = "Hi! I am ready to help.";
export const FAIL_WELCOME_DESCRIPTION = "Fail this welcome after the browser attaches.";
export const FILE_PROMPT = "Send the report to the group";
export const ATTACH_FILES_PROMPT = "Attach the screenshot and notes to this reply";
export const FAIL_AFTER_ATTACH_PROMPT = "Fail after attaching the screenshot and notes";
export const ATTACHMENT_PNG = "iVBORw0KGgoAAAANSUhEUgAAABgAAAAQCAIAAACDRijCAAAALUlEQVR4nGN48Ok/HKmVb4AjUsUZhrFBlGhGFh/OBg2+WBt8Bg2+WFMbbAYBAEN1Fq7YsIkMAAAAAElFTkSuQmCC";
export const ATTACHMENT_NOTES = "Screenshot captured for review.\n";
export const REPORT_CONTENT = "# Launch report\n\nReady for review.\n";
export const REMEMBER_GREEN_TURN = "Remember that my favourite colour is green";
export const GREEN_MEMORY = "The person's favourite colour is green";
export const REMEMBER_GREEN_REPLY = "I'll keep that in mind.";
export const RECALL_COLOUR_TURN = "What is my favourite colour?";
export const RECALL_GREEN_REPLY = "I remember: green.";
export const NO_COLOUR_MEMORY_REPLY = "I don't remember your favourite colour.";

function port(key: string, fallback: number): number {
  const value = Number(process.env[key] ?? fallback);
  if (!Number.isInteger(value) || value < 1024 || value > 65535 || [3000, 4300, 4301, 5173, 5432].includes(value)) {
    throw new Error(`${key} must be a non-development port between 1024 and 65535`);
  }
  return value;
}

export function e2ePorts() {
  const api = port("OWNBOT_E2E_API_PORT", 13000);
  const web = port("OWNBOT_E2E_WEB_PORT", 15173);
  if (api === web) throw new Error("OwnBot E2E requires distinct API and web ports");
  return { api, web };
}

export function assertE2eDatabaseUrl(value: string | undefined): asserts value is string {
  if (!value) throw new Error("OwnBot E2E requires a temporary Postgres database");
  const url = new URL(value);
  if (url.protocol !== "postgres:" || url.pathname !== `/${E2E_DATABASE_NAME}` || url.search) {
    throw new Error(`OwnBot E2E accepts only a Postgres URL for ${E2E_DATABASE_NAME} with no query parameters`);
  }
}
export const CHECK_SKILL_PLUGIN_TURN = "Check the skill plugin and allowlist for this turn.";
export const SKILL_PLUGIN_LOADED = "The OwnBot skill plugin is loaded.";
export const SKILL_PLUGIN_ABSENT = "The OwnBot skill plugin is absent.";

export const TASK_REVIEW_BRIEF = "Prepare the sample review packet.";
export const TASK_REVIEW_RESULT = "The sample packet is ready.";
export const TASK_DELEGATE_PROMPT = "Please start a task to review the sample packet.";
export const TASK_DELEGATE_TITLE = "Review the sample packet";
