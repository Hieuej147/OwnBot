import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { SEND_BOT_MESSAGE_TOOL } from "@ownbot/contracts";
import {
  appendMessages, botDeliveries, createDb, createRun, createThread, currentDatabaseName, DEV_USER_ID,
  ensureLocalBotInbox, recordEffect, skillQuestions,
} from "../../../packages/db/src/index.ts";
import { assertE2eDatabaseUrl, E2E_DATABASE_NAME, TASK_REVIEW_BRIEF, TASK_REVIEW_RESULT } from "./environment.ts";
import { chat, expectReady, seedBot, sendMessage } from "./helpers.ts";

const skillName = "review-sample-packet";
const firstReply = "I reviewed the first sample.";
const secondPrompt = "Review the second sample";
const thirdReply = "I reviewed the third sample.";
const exchanges = [
  ["Review the first sample", firstReply],
  [secondPrompt, "I reviewed the second sample."],
  ["Review the third sample", thirdReply],
] as const;

async function seedTimeline(page: Page) {
  const databaseUrl = process.env.DATABASE_URL;
  assertE2eDatabaseUrl(databaseUrl);
  const { db, close } = createDb(databaseUrl);
  try {
    if (await currentDatabaseName(db) !== E2E_DATABASE_NAME) {
      throw new Error(`Refusing to seed any database other than ${E2E_DATABASE_NAME}`);
    }
    const sender = await seedBot(page);
    const recipient = await seedBot(page);
    const userId = DEV_USER_ID;
    const thread = await createThread(db, { userId, botId: sender.id });
    const inbox = await ensureLocalBotInbox(db, { userId, botId: recipient.id });
    if (!inbox) throw new Error("The recipient bot has no inbox");

    const start = Date.UTC(2025, 0, 1);
    const sourceRunId = randomUUID();
    let parentId: string | null = null;
    for (const [index, [prompt, reply]] of exchanges.entries()) {
      const { id: runId } = await createRun(db, {
        id: index === 0 ? sourceRunId : randomUUID(), threadId: thread.id, status: "completed",
      });
      const replyId = randomUUID();
      await appendMessages(db, {
        userId, threadId: thread.id, parentId, createdAt: new Date(start + index * 1000),
        messages: [
          { id: randomUUID(), role: "user", content: { text: prompt }, runId },
          { id: replyId, role: "assistant", content: { text: reply }, runId },
        ],
      });
      parentId = replyId;
    }

    // Place both cards between the first reply at +1 ms and the second prompt at +1000 ms.
    const createdAt = new Date(start + 500);
    await db.insert(skillQuestions).values({
      userId, threadId: thread.id, botId: sender.id, key: `create:${skillName}`, kind: "create", status: "saved", createdAt,
      draft: {
        name: skillName, description: "Review a sample packet.", whenToUse: "A sample packet is ready for review.",
        steps: ["Check the packet for missing pages."], checks: [], askFirst: [],
        source: { threadId: thread.id, turnIds: [sourceRunId] },
      },
    });
    const argsFingerprint = "a".repeat(64);
    const { effect } = await recordEffect(db, {
      userId, threadId: thread.id, botId: sender.id, runId: sourceRunId, toolCallId: randomUUID(),
      tool: SEND_BOT_MESSAGE_TOOL, intent: "write", argsFingerprint, status: "executing", decidedAuditId: randomUUID(),
    });
    // Leave the receipt queued for the mailbox without scheduling delivery to the recipient.
    await db.insert(botDeliveries).values({
      userId, senderBotId: sender.id, senderName: sender.name, sourceThreadId: thread.id, sourceRunId,
      recipientBotId: recipient.id, recipientThreadId: inbox.id, originEffectId: effect.id, argsFingerprint,
      text: "The first sample is ready for a second look.", expectsReply: false, status: "queued", createdAt,
    });
    return thread.id;
  } finally {
    await close();
  }
}

test("keeps skill and bot message cards between the turns where they happened", async ({ page }) => {
  await page.goto("/", { waitUntil: "commit" });
  const threadId = await seedTimeline(page);
  await page.goto(`/c/${threadId}`, { waitUntil: "commit" });

  const conversation = chat(page);
  const message = (text: string) => conversation.getByText(text, { exact: true });
  const skill = conversation.getByRole("region", { name: "Skill created", exact: true }).locator("summary");
  const mailbox = conversation.locator("summary").filter({ hasText: /^Bot messages \(1\)$/ });

  async function expectCardsInOrder(lastReply: string) {
    for (const [card, label] of [[skill, `Skill created ${skillName}`], [mailbox, "Bot messages (1)"]] as const) {
      await expect(card).toBeVisible();
      // Playwright returns the combined locator matches in DOM order.
      await expect(message(firstReply).or(card).or(message(secondPrompt)).or(message(lastReply)))
        .toHaveText([firstReply, label, secondPrompt, lastReply]);
    }
  }

  await expectCardsInOrder(thirdReply);
  await expectReady(page);
  await sendMessage(page, TASK_REVIEW_BRIEF);
  await expect(message(TASK_REVIEW_RESULT)).toBeVisible();
  await expectReady(page);
  await expectCardsInOrder(TASK_REVIEW_RESULT);
  // The earlier-history view is not checked here: Clear context only shows on a bot's main chat
  // (chat-pane.tsx), and this seeded thread is not one. Unit tests cover EarlierMessages placement.
});
