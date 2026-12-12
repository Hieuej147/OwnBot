// The DOM helpers set up jsdom globals on import, before react-dom loads.
import { alerts, button, field, mountComponent, settled, submit, type, type Mounted } from "../../../apps/web/src/components/bots/connectors/test-dom.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { BotOverview, BotRecord, CreateBotBody, UpdateBotBody } from "@ownbot/contracts";
import { deleteUsersByIds, getBotForUser } from "@ownbot/db";
import { actAs, routeFetchToApp } from "./app-fetch.ts";
import { type AgentHarness, createAgentHarness, seedActor } from "./harness.ts";

interface EditorProps {
  bot: BotRecord;
  section: "general" | "instructions" | "runtime";
  onSave: (patch: UpdateBotBody) => Promise<void>;
}

/**
 * The web modules under test. They are JSX and Bundler-resolved, outside testkit's compiler
 * settings (no JSX, NodeNext), so vitest loads them at run time and these types state what the
 * test relies on.
 */
interface Web {
  BotEditor: Parameters<typeof mountComponent<EditorProps>>[0];
  createBot(input: CreateBotBody): Promise<BotRecord>;
  listBots(): Promise<BotOverview[]>;
  updateBot(id: string, patch: UpdateBotBody): Promise<BotRecord>;
  archiveBot(id: string): Promise<void>;
}

async function loadWeb(): Promise<Web> {
  const src = "../../../apps/web/src";
  const [editor, api] = await Promise.all([import(`${src}/components/bots/bot-editor.tsx`), import(`${src}/api/bots.ts`)]);
  return { BotEditor: editor.default, createBot: api.createBot, listBots: api.listBots, updateBot: api.updateBot, archiveBot: api.archiveBot };
}

const { BotEditor, createBot, listBots, updateBot, archiveBot } = await loadWeb();

/**
 * SS02 (V2, narrow part): two settings tabs opened on the same snapshot of a bot, each saving its
 * own section through the real bot editor, web client and server. One save is held at a gate until
 * the other has landed, so the late one is the one that was built from the older snapshot. A save
 * must carry only what its own form changed: the other tab's fields survive.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

describe.skipIf(!enabled)("bot settings sections against the real server (Postgres)", () => {
  let harness: AgentHarness;
  const actors: string[] = [];
  const mounted: Mounted[] = [];
  /** Bodies of the PATCH requests the web client sent, in the order they were sent. */
  let patches: unknown[];
  /** When set, the next PATCH waits for it before reaching the server. */
  let gate: Promise<void> | null;
  let arrivedAtGate: () => void;

  beforeAll(() => {
    harness = createAgentHarness();
  });

  beforeEach(() => {
    routeFetchToApp(harness.app);
    const routed = globalThis.fetch;
    patches = [];
    gate = null;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        patches.push(JSON.parse(String(init.body)));
        const held = gate;
        gate = null;
        if (held) {
          arrivedAtGate();
          await held;
        }
      }
      return routed(input, init);
    });
  });

  afterEach(() => {
    for (const view of mounted.splice(0)) view.unmount();
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    if (harness) await deleteUsersByIds(harness.db, actors);
    await harness?.handle.close();
  });

  /** The next PATCH stops before the server until `release`; `arrived` settles once it is there. */
  function holdNextPatch(): { arrived: Promise<void>; release: () => void } {
    let release!: () => void;
    gate = new Promise<void>((resolve) => (release = resolve));
    const arrived = new Promise<void>((resolve) => (arrivedAtGate = resolve));
    return { arrived, release };
  }

  async function signedIn(): Promise<string> {
    const userId = await seedActor(harness.db);
    actors.push(userId);
    actAs(userId);
    return userId;
  }

  async function seedBot(): Promise<BotRecord> {
    const created = await createBot({
      name: "Researcher", description: "Finds sources", instructions: "Cite every claim.",
      modelId: "model-a", thinkingLevel: "high", reasoningDisplay: "on", runtime: { kind: "cli", provider: "pi" },
      color: "#336699", avatar: null,
    });
    // What a tab opened now shows: the bot as the list returns it.
    return (await listBots()).find((bot) => bot.id === created.id)!;
  }

  /** A settings tab on one section of `snapshot`; `saved` settles when its save request has answered. */
  async function tab(snapshot: BotRecord, section: "general" | "instructions" | "runtime") {
    const saves: Promise<unknown>[] = [];
    const view = await mountComponent(BotEditor, {
      bot: snapshot, section,
      onSave: async (input) => {
        const request = updateBot(snapshot.id, input);
        saves.push(request.then(() => null, (error: unknown) => error));
        await request;
      },
    });
    mounted.push(view);
    return { container: view.container, saved: () => Promise.all(saves) };
  }

  async function typeText(control: HTMLTextAreaElement | HTMLInputElement, value: string): Promise<void> {
    if (control.tagName !== "TEXTAREA") return type(control as HTMLInputElement, value);
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    await settled(() => {
      setter.call(control, value);
      control.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
  }

  test("an instructions save that lands last keeps the model and thinking level cleared in another tab", async () => {
    const userId = await signedIn();
    const snapshot = await seedBot();
    const instructions = await tab(snapshot, "instructions");
    const runtime = await tab(snapshot, "runtime");

    await typeText(field<HTMLTextAreaElement>(instructions.container, "Instructions (system prompt)"), "Cite every claim with a link.");
    await type(field(runtime.container, "Model"), "");
    await type(field<HTMLSelectElement>(runtime.container, "Effort"), "");

    const held = holdNextPatch();
    await submit(instructions.container);
    await held.arrived;
    await submit(runtime.container);
    await runtime.saved();
    held.release();
    await instructions.saved();
    await settled(() => {});

    expect(await getBotForUser(harness.db, { botId: snapshot.id, userId })).toMatchObject({
      name: "Researcher", description: "Finds sources", instructions: "Cite every claim with a link.",
      modelId: null, thinkingLevel: null, reasoningDisplay: "on", runtimeKind: "cli",
    });
    // Each tab sent only what its form changed; clearing is an explicit null.
    expect(patches).toEqual([{ instructions: "Cite every claim with a link." }, { modelId: null, thinkingLevel: null }]);
    expect(alerts(instructions.container)).toEqual([]);
    expect(alerts(runtime.container)).toEqual([]);
  });

  test("a general save that lands last keeps the instructions saved in another tab", async () => {
    const userId = await signedIn();
    const snapshot = await seedBot();
    const instructions = await tab(snapshot, "instructions");
    const general = await tab(snapshot, "general");

    await typeText(field<HTMLTextAreaElement>(instructions.container, "Instructions (system prompt)"), "Answer in one paragraph.");
    await type(field(general.container, "Name"), "Scout");
    await typeText(field<HTMLTextAreaElement>(general.container, "Description"), "");

    const held = holdNextPatch();
    await submit(general.container);
    await held.arrived;
    await submit(instructions.container);
    await instructions.saved();
    held.release();
    await general.saved();
    await settled(() => {});

    expect(await getBotForUser(harness.db, { botId: snapshot.id, userId })).toMatchObject({
      name: "Scout", description: "", instructions: "Answer in one paragraph.", modelId: "model-a", thinkingLevel: "high",
    });
    expect(patches).toEqual([{ name: "Scout", description: "" }, { instructions: "Answer in one paragraph." }]);
  });

  test("a save refused for an archived bot (409) or another user's bot (404) keeps the draft and changes nothing", async () => {
    const owner = await signedIn();
    const snapshot = await seedBot();
    const archivedTab = await tab(snapshot, "instructions");
    await archiveBot(snapshot.id);

    const draft = "Draft that must survive.";
    await typeText(field<HTMLTextAreaElement>(archivedTab.container, "Instructions (system prompt)"), draft);
    await submit(archivedTab.container);
    expect(await archivedTab.saved()).toEqual([expect.objectContaining({ status: 409, body: { error: "bot_archived" } })]);
    await settled(() => {});
    expect(alerts(archivedTab.container)).toHaveLength(1);
    expect(field<HTMLTextAreaElement>(archivedTab.container, "Instructions (system prompt)").value).toBe(draft);
    expect(button(archivedTab.container, "Save changes").disabled).toBe(false);
    expect((await getBotForUser(harness.db, { botId: snapshot.id, userId: owner }))?.instructions).toBe("Cite every claim.");

    const ownersBot = await seedBot();
    // A tab of someone else, holding the owner's bot (a shared link): the server hides the bot.
    await signedIn();
    const foreignTab = await tab(ownersBot, "general");
    await type(field(foreignTab.container, "Name"), "Taken");
    await submit(foreignTab.container);
    expect(await foreignTab.saved()).toEqual([expect.objectContaining({ status: 404, body: { error: "not_found" } })]);
    await settled(() => {});
    expect(alerts(foreignTab.container)).toHaveLength(1);
    expect(field(foreignTab.container, "Name").value).toBe("Taken");
    expect((await getBotForUser(harness.db, { botId: ownersBot.id, userId: owner }))?.name).toBe("Researcher");
  });
});
