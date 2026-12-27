import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { startWorker } from "../../../worker/src/index.ts";
import { FakeSandboxProvider, PROVIDER_SESSIONS } from "../../../../packages/adapters/src/index.ts";
import { fakeClaude } from "../../../../packages/testkit/src/fixtures/provider-fakes/claude.mjs";
import { fakeAcp } from "../../../../packages/testkit/src/fixtures/provider-fakes/acp.mjs";
import { fakeCodexAppServer } from "../../../../packages/testkit/src/fixtures/provider-fakes/codex.mjs";
import { memoryProviderProcess } from "../../../../packages/testkit/src/provider-fakes.ts";
import { createSandboxLifecycle } from "../../../../packages/runner/src/sandbox/lifecycle.ts";
import { CLAUDE_SKILLS_PATH } from "@ownbot/contracts";
import { HTML_PAGE, HTML_PAGE_PROMPT, HTML_PAGE_REPLY, HTML_REPLY_PROMPT, HTML_REPLY_TEXT,
  STREAM_HTML_PAGE, STREAM_HTML_PAGE_CUT, STREAM_HTML_PAGE_PROMPT, UPDATED_HTML_REPLY, replyPage } from "./html-page.ts";
import { CUSTOM, CUSTOM_ACTION_REPLY, CUSTOM_PROMPT, DASHBOARD, DASHBOARD_PROMPT, IMAGE_CARD, IMAGE_CARD_PROMPT, IMAGE_CARD_URL, PLAN_NOTE_REPLY, UPDATE_FORM, UPDATE_FORM_PROMPT } from "./a2ui-blocks.ts";
import {
  APPROVAL_PROMPT, ASK_PROMPT, ATTACH_FILES_PROMPT, ATTACHMENT_NOTES, ATTACHMENT_PNG, CONFIRM_PROMPT, FAIL_AFTER_ATTACH_PROMPT, FAIL_WELCOME_DESCRIPTION,
  FILE_PROMPT, GREEN_MEMORY, HOLD_CHAT_QUEUE_TURN, HOLD_NATIVE_ANSWER_PROMPT, NATIVE_ASK_PROMPT, NO_COLOUR_MEMORY_REPLY,
  RECALL_COLOUR_TURN, RECALL_GREEN_REPLY, RELEASE_CHAT_QUEUE_TURN, REMEMBER_GREEN_REPLY, REMEMBER_GREEN_TURN,
  REPORT_CONTENT, RICH_UI_PROMPT, RICH_UI_TEXT, STREAM_RICH_UI_PROMPT, WELCOME_SETUP,
  CHECK_SKILL_PLUGIN_TURN, SKILL_PLUGIN_ABSENT, SKILL_PLUGIN_LOADED,
  TASK_DELEGATE_PROMPT, TASK_DELEGATE_TITLE, TASK_REVIEW_BRIEF, TASK_REVIEW_RESULT,
  LOOPBACK, TRACE_PROMPT, TRACE_REPLY, VAULT_ORIGIN, VAULT_PATH, VAULT_PROMPT, VAULT_REPLY, VAULT_VALUE,
} from "../environment.ts";

/** Seeds the files the attach e2e shares. Runs of one bot can provision at once, so each bot is seeded once. */
class AttachmentFixtureSandbox extends FakeSandboxProvider {
  private readonly seeded = new Map<string, Promise<void>>();

  async fetchVisualMedia(_computer: unknown, { url, kind }: { url: string; kind: string }) {
    if (url !== IMAGE_CARD_URL || kind !== "image") throw new Error("Unknown media fixture.");
    return new Response(Buffer.from(ATTACHMENT_PNG, "base64")).body!;
  }

  override async provision(request: Parameters<FakeSandboxProvider["provision"]>[0]) {
    const computer = await super.provision(request);
    let seeding = this.seeded.get(computer.botId);
    if (!seeding) {
      const png = Buffer.from(ATTACHMENT_PNG, "base64");
      seeding = (async () => {
        await this.writeFileBytes(computer, { path: "screenshot.png", sizeBytes: png.length, bytes: (async function* () { yield png; })() });
        await this.writeFile(computer, { path: "notes.txt", content: ATTACHMENT_NOTES, append: false });
      })();
      this.seeded.set(computer.botId, seeding);
    }
    await seeding;
    return computer;
  }
}

export async function startFakeWorker() {
  const claude = PROVIDER_SESSIONS.claude;
  const codex = PROVIDER_SESSIONS.codex;
  const opencode = PROVIDER_SESSIONS.opencode;
  if (!claude || !codex || !opencode) throw new Error("The Claude, Codex and OpenCode adapters are required for OwnBot E2E");
  const api = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== VAULT_PATH || request.headers.authorization !== `Bearer ${VAULT_VALUE}`) {
      response.writeHead(401).end("Denied");
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" }).write(VAULT_VALUE.slice(0, 10));
    response.end(`${VAULT_VALUE.slice(10)}\nInventory found`);
  });
  api.listen(0, LOOPBACK);
  await once(api, "listening");
  api.unref();
  const { port } = api.address() as AddressInfo;
  return startWorker(undefined, {
    claude: (start) => claude({
      ...start,
      launch: async (args) => memoryProviderProcess((send) => fakeClaude(send, () => {}, args, {
        holdTurn: (text: string) => text.endsWith(HOLD_CHAT_QUEUE_TURN) || text.endsWith(HOLD_NATIVE_ANSWER_PROMPT),
        releaseTurn: (text: string) => text === RELEASE_CHAT_QUEUE_TURN,
        askQuestion: (text: string) => text.endsWith(ASK_PROMPT),
        nativeQuestion: (text: string) => text.endsWith(NATIVE_ASK_PROMPT),
        confirmCard: (text: string) => text.endsWith(CONFIRM_PROMPT),
        attachReply: (text: string) => [ATTACH_FILES_PROMPT, FAIL_AFTER_ATTACH_PROMPT].some((prompt) => text.endsWith(prompt))
          ? ["/workspace/screenshot.png", "notes.txt"] : undefined,
        sendFile: (text: string) => text.endsWith(FILE_PROMPT) ? REPORT_CONTENT : undefined,
        scriptedTurn: (text, { pluginDirs, skillAllowlist }) => {
          if (text.endsWith(TRACE_PROMPT)) return { reply: TRACE_REPLY, trace: [
            { name: "browser_navigate", input: { url: "https://example.test/" },
              output: JSON.stringify({ ok: true, url: "https://example.test/", title: "Sample page" }) },
            { name: "browser_snapshot", input: {}, output: JSON.stringify({ ok: false, reason: "The page closed." }), failed: true },
            { name: "Bash", input: { command: "pwd" }, output: "Sample command output" },
            { name: "Read", input: { file_path: "/workspace/sample.md" }, output: "Sample file content" },
            { name: "mcp__gmail__send_message", input: {}, output: "Sample message sent" },
            { name: "TraceFixture", input: {}, output: "###### Fixture result heading", failed: true },
          ] };
          if (text.endsWith(TASK_REVIEW_BRIEF)) return { reply: TASK_REVIEW_RESULT };
          if (text.endsWith(TASK_DELEGATE_PROMPT)) return {
            task: { title: TASK_DELEGATE_TITLE, brief: TASK_REVIEW_BRIEF },
            reply: "I started a task to review the sample packet.",
          };
          if (text.endsWith(VAULT_PROMPT)) return { reply: VAULT_REPLY,
            vault: { name: "inventory", origin: VAULT_ORIGIN, url: `${VAULT_ORIGIN}${VAULT_PATH}` } };
          if (text.endsWith(HTML_PAGE_PROMPT)) return { reply: HTML_PAGE_REPLY, htmlPage: HTML_PAGE, holdAfterUi: true };
          if (text.endsWith(STREAM_HTML_PAGE_PROMPT)) return {
            reply: HTML_PAGE_REPLY, htmlPage: STREAM_HTML_PAGE, pauseArgsAfter: STREAM_HTML_PAGE_CUT,
          };
          if (text.endsWith(HTML_REPLY_PROMPT)) return { reply: HTML_PAGE_REPLY, htmlPage: replyPage("Reply page", HTML_REPLY_TEXT) };
          if (text.endsWith(DASHBOARD_PROMPT)) return { reply: "The dashboard is ready.", richUi: [DASHBOARD] };
          if (text.endsWith(CUSTOM_PROMPT)) return { reply: "The seat map is ready.", richUi: [CUSTOM] };
          if (text.endsWith(IMAGE_CARD_PROMPT)) return { reply: "The photo is ready.", richUi: [IMAGE_CARD] };
          if (text.endsWith(UPDATE_FORM_PROMPT)) return { reply: "The plans are ready.", richUi: [UPDATE_FORM] };
          const patch = /Update the (plans|seat map|page) fixture ([\da-f-]{36}) at revision (\d+)\.$/.exec(text);
          if (patch) {
            const target = { surfaceId: patch[2], expectedRevision: Number(patch[3]) };
            if (patch[1] === "page") return { reply: "The page was updated.", htmlPage: {
              ...replyPage("Updated reply page", UPDATED_HTML_REPLY), replace: target,
            } };
            if (patch[1] === "seat map") return { reply: "The seat map was updated.", uiUpdate: { ...target,
              dataUpdates: [{ path: "/layout/seat", value: "A2" }],
            } };
            return { reply: "The plans were updated.", uiUpdate: { ...target,
              componentUpdates: [{ op: "set", component: { id: "details", component: "Collapsible", title: "Updated plan details", child: "plans" } }],
              dataUpdates: [
                { op: "remove", path: "/plans/items/0" },
                { op: "append", path: "/plans/items", value: [{ label: "Plan 10", values: ["$10"] }] },
              ],
            } };
          }
          if (text.includes('"action":"reserve_seat"') && text.includes('"selection":{"seat":"A1"}')) return { reply: CUSTOM_ACTION_REPLY };
          if (text.includes('"action":"save_plan_note"') && text.includes('"note":"Annual plan"')) return { reply: PLAN_NOTE_REPLY };
          if (text.endsWith(STREAM_RICH_UI_PROMPT)) return {
            reply: RICH_UI_TEXT, pauseArgsAfter: '{"label":"Basic","values":["$10"]}', richUi: [{
              template: "comparison", summary: "The Basic plan costs less.",
              data: { title: "Plan pricing", columns: ["Price"], items: [
                { label: "Basic", values: ["$10"] }, { label: "Pro", values: ["$20"] },
              ] },
            }],
          };
          if (text.endsWith(RICH_UI_PROMPT)) return {
            reply: RICH_UI_TEXT, holdAfterUi: true, richUi: [{
              template: "comparison", summary: "The Basic plan costs less.",
              data: { title: "Plan pricing", columns: ["Price"], items: [
                { label: "Basic", values: ["$10"] }, { label: "Pro", values: ["$20"] },
              ] },
            }, {
              template: "chart", summary: "Tuesday had the most signups.",
              data: { title: "Daily signups", kind: "bar", series: ["Signups"], points: [
                { label: "Monday", values: [7] }, { label: "Tuesday", values: [12] },
                ...Array.from({ length: 4998 }, (_, index) => ({ label: `Day ${index + 3}`, values: [index % 7] })),
              ] },
            }],
          };
          if (text.endsWith(CHECK_SKILL_PLUGIN_TURN)) {
            const plugin = pluginDirs.includes(CLAUDE_SKILLS_PATH) ? SKILL_PLUGIN_LOADED : SKILL_PLUGIN_ABSENT;
            const allowlist = skillAllowlist === undefined ? "omitted" : skillAllowlist.join(", ") || "empty";
            return { reply: `${plugin} Skill allowlist: ${allowlist}.` };
          }
          if (text.endsWith(REMEMBER_GREEN_TURN)) return { remember: GREEN_MEMORY, reply: REMEMBER_GREEN_REPLY };
          if (!text.endsWith(RECALL_COLOUR_TURN)) return;
          const block = text.match(/^<bot-memory>\n([\s\S]*?)\n<\/bot-memory>/)?.[1];
          if (block === undefined) return { reply: "I received no saved-memory block." };
          return { reply: block.includes(GREEN_MEMORY) ? RECALL_GREEN_REPLY : NO_COLOUR_MEMORY_REPLY };
        },
        replyOnly: (text) => !text.split("\n").at(-1)?.endsWith(APPROVAL_PROMPT),
        welcomeTurn: (text: string) => text.includes(WELCOME_SETUP),
        failTurn: (text: string) => text.endsWith(FAIL_AFTER_ATTACH_PROMPT)
          || (text.includes(WELCOME_SETUP) && text.includes(FAIL_WELCOME_DESCRIPTION)),
      })),
    }),
    codex: (start) => codex({
      ...start,
      launch: async () => memoryProviderProcess((send) => fakeCodexAppServer((message) => send({ ...message }), () => {})),
    }),
    opencode: (start) => opencode({
      ...start,
      launch: async (args) => memoryProviderProcess((send) => fakeAcp(
        (message) => send({ jsonrpc: "2.0", ...message }), () => {}, args,
      )),
    }),
  }, (db, settings) => createSandboxLifecycle({
    db, provider: new AttachmentFixtureSandbox(), deployment: settings.deployment, egressCeiling: settings.egressCeiling,
  }), (input, init) => {
    if (String(input) !== `${VAULT_ORIGIN}${VAULT_PATH}`) throw new Error("Unknown vault fixture URL");
    return fetch(`http://${LOOPBACK}:${port}${VAULT_PATH}`, init);
  });
}
