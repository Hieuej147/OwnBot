import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createElement, useState, type ComponentProps } from "react";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { alerts, button, click, field, mount, settled, submit, type, type Mounted } from "../bots/connectors/test-dom";
import { TooltipProvider } from "../ui/tooltip";
import type { Bot } from "../../api/bots";
import { Link, MemoryRouter, Outlet, RouterProvider, createMemoryRouter } from "react-router-dom";
import { settingsPath } from "../../app/routes";
import { DraftGuard } from "./draft-guard";
import BotProfile from "../bots/bot-profile";
import BotSettingsView from "../bots/settings/bot-settings";
import AccountSettingsView from "./account-settings";

function BotSettings({ initialSection, onAccount = () => {}, ...props }: Omit<ComponentProps<typeof BotSettingsView>, "section" | "onSection" | "onAccount"> & { initialSection: ComponentProps<typeof BotSettingsView>["section"]; onAccount?: ComponentProps<typeof BotSettingsView>["onAccount"] }) {
  const [section, onSection] = useState(initialSection);
  return createElement(BotSettingsView, { ...props, section, onSection, onAccount });
}
/** Navigate from an open settings sub-page to another grouped section via Back. */
async function openSection(container: HTMLElement, label: string) {
  await click(button(container, "Back"));
  const target = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent?.includes(label));
  if (!target) throw new Error(`no section button containing ${label}`);
  await click(target);
}
/** The account pages as the settings layout shows them: links between pages, drafts held on leaving. */
function accountRouter(path: string) {
  const page = (section: "general" | "connections" | "secrets") => createElement(AccountSettingsView, { section });
  const layout = createElement(DraftGuard, { blockNavigation: true, children: createElement("div", null,
    createElement("nav", { "aria-label": "Settings" }, ...(["general", "connections", "secrets"] as const).map((section) => createElement(Link, { key: section, to: settingsPath(section) }, section))),
    createElement(Outlet)) });
  return createMemoryRouter([{ element: layout, children: [
    { path: settingsPath("general"), element: page("general") },
    { path: settingsPath("connections"), element: page("connections") },
    { path: settingsPath("secrets"), element: page("secrets") },
  ] }], { initialEntries: [path] });
}
const navLink = (name: string) => [...document.querySelectorAll('nav[aria-label="Settings"] a')].find((link) => link.textContent === name) as HTMLElement;

vi.mock("../bots/bot-avatar", () => ({ Avatar: () => createElement("span", { "data-avatar": true }) }));
vi.mock("../bots/avatar-studio", () => ({ default: () => createElement("p", null, "Appearance studio") }));
notifyManager.setScheduler(queueMicrotask);
const id = "22222222-2222-4222-8222-222222222222";
const botId = "33333333-3333-4333-8333-333333333333";
const at = "2099-11-07T09:00:00.000Z";
const bot: Bot = { id: botId, name: "Assistant", description: "Daily helper", instructions: "Be helpful", modelId: null, thinkingLevel: "high", reasoningDisplay: "on", runtime: { kind: "cli", provider: null }, color: "#000000", avatar: null, pinned: false, lastActivityAt: null, lastMessagePreview: null, activity: { running: null, lastFailure: null }, unreadChats: 0, pendingApprovals: 0 };
const routine = { id, botId, threadId: id, name: "Morning", prompt: "Summarize", cron: "0 9 * * *", timezone: "UTC", triggers: [{ type: "cron", cron: "0 9 * * *", timezone: "UTC" }], modelId: null, thinkingLevel: null, webhookEnabled: true, enabled: true, nextRunAt: at, createdAt: at, updatedAt: at };
let mounted: Mounted | undefined;
let client: QueryClient;
let answers: Record<string, unknown>;
const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
  if (!(String(url) in answers)) throw new Error(`Unexpected request: ${url}`);
  return { ok: true, status: 200, json: async () => answers[String(url)] } as Response;
});
beforeEach(() => {
  for (const key of ["Node", "NodeFilter", "Element", "Event", "CustomEvent", "MutationObserver", "HTMLInputElement"] as const) vi.stubGlobal(key, window[key]);
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", fetchMock);
  answers = {
    "/api/routines": { schedules: [routine] }, [`/api/bots/${botId}/threads`]: { threads: [{ id, botId, title: "Own", createdAt: at, updatedAt: at, archivedAt: null }] },
    [`/api/routines/${id}/fires?limit=20`]: { fires: [], nextOffset: null, nextCursor: null },
    [`/api/routines/${id}/runs?limit=20`]: { runs: [], nextCursor: null },
    "/api/me/timezone": { timezone: "UTC" }, "/api/me": { user: { id, email: "owner@example.test", name: null, role: "owner" } },
    [`/api/bots/${botId}/integrations`]: { integrations: [{ id, provider: "webhook", enabled: true, configured: true, revision: 1 }] },
    "/api/mcp-servers": { servers: [] }, "/api/mcp-servers/credentials": { connections: [] }, [`/api/bots/${botId}/mcp-servers`]: { grants: [] },
    "/api/secrets": { secrets: [] }, "/api/config": { enabled: false },
  };
});
afterEach(async () => { mounted?.unmount(); mounted = undefined; await settled(() => {}); client?.clear(); fetchMock.mockClear(); vi.unstubAllGlobals(); });
const body = () => document.body;
async function show(element: ReturnType<typeof createElement>) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(TooltipProvider, null, element)));
  return document.body;
}

test("the bot profile has summaries and opens the full settings only on request", async () => {
  const openSettings = vi.fn();
  const roster = { busy: false, error: null, pin: async () => true, reorder: async () => true, archive: async () => true };
  await show(createElement(MemoryRouter, null, createElement(BotProfile, { bot, motion: "idle", chatHref: `/c/new?bot=${botId}`, onOpenSettings: openSettings, onAppearanceChange: async () => {}, roster })));
  expect(body().querySelector("form")).toBeNull(); expect(body().textContent).not.toContain("Appearance studio"); expect(body().textContent).not.toContain("Instructions (system prompt)");
  expect(body().textContent).toContain("Last fire: No fires yet"); expect(body().textContent).toContain("No connections assigned");
  expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/secrets")).toBe(false);
  await click(button(body(), "Bot settings")); expect(openSettings).toHaveBeenCalledWith("general");
});
test("grouped root organizes sections into Profile, Brain, Knows, Does, and Notify me", async () => {
  await show(createElement(BotSettings, { bot, motion: "idle", initialSection: null, onSave: async () => {}, onAppearanceChange: async () => {}, onClose: () => {} }));
  expect(body().textContent).toContain("Profile");
  expect(body().textContent).toContain("Brain");
  expect(body().textContent).toContain("Knows");
  expect(body().textContent).toContain("Does");
  expect(body().textContent).toContain("Notify me");
  const general = [...body().querySelectorAll("button")].find((candidate) => candidate.textContent?.includes("General"))!;
  await click(general);
  expect(field<HTMLInputElement>(body(), "Name").value).toBe("Assistant");
});
test("settings show one editor at a time and save only the field changed in that section", async () => {
  const save = vi.fn(async () => {});
  await show(createElement(BotSettings, { bot, motion: "idle", initialSection: "general", onSave: save, onAppearanceChange: async () => {}, onClose: () => {} }));
  expect(body().textContent).not.toContain("Instructions (system prompt)"); expect(body().textContent).not.toContain("Appearance studio");
  await openSection(body(), "Instructions"); expect(field<HTMLTextAreaElement>(body(), "Instructions (system prompt)").value).toBe("Be helpful");
  expect(body().querySelector('input[required]')).toBeNull();
  await openSection(body(), "Model & runtime"); await type(field(body(), "Model"), "my-model"); await submit(body());
  // Fields of other sections stay out of the request: the server keeps what a PATCH leaves out.
  expect(save).toHaveBeenCalledWith({ modelId: "my-model" });
});
test("leaving a dirty sub-page offers keep editing or discard and Cancel resets the current draft", async () => {
  await show(createElement(BotSettings, { bot, motion: "idle", initialSection: "general", onSave: async () => {}, onAppearanceChange: async () => {}, onClose: () => {} }));
  await type(field(body(), "Name"), "Unsaved"); await click(button(body(), "Back"));
  expect(body().textContent).toContain("Discard unsaved changes?"); await click(button(body(), "Keep editing")); expect(field<HTMLInputElement>(body(), "Name").value).toBe("Unsaved");
  await click(button(body(), "Back")); await click(button(body(), "Discard changes"));
  const instructions = [...body().querySelectorAll("button")].find((candidate) => candidate.textContent?.includes("Instructions"))!;
  await click(instructions); expect(body().textContent).toContain("Instructions (system prompt)");
  await openSection(body(), "General"); expect(field<HTMLInputElement>(body(), "Name").value).toBe("Assistant");
  await type(field(body(), "Name"), "Another draft"); await click(button(body(), "Cancel")); expect(field<HTMLInputElement>(body(), "Name").value).toBe("Assistant");
});
test("failed saves keep the form and block closing until the draft is discarded", async () => {
  const close = vi.fn();
  await show(createElement(BotSettings, { bot, motion: "idle", initialSection: "general", onSave: async () => { throw new Error("Save refused"); }, onAppearanceChange: async () => {}, onClose: close }));
  await type(field(body(), "Name"), "Unsaved"); await submit(body()); expect(alerts(body()).join()).toContain("Save refused");
  await click(button(body(), "Close")); expect(close).not.toHaveBeenCalled(); await click(button(body(), "Discard changes")); expect(close).toHaveBeenCalledOnce();
});
test("a save in flight prevents navigation and a successful save clears the draft", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  function Harness() {
    const [value, setValue] = useState(bot);
    return createElement(BotSettings, { bot: value, motion: "idle", initialSection: "general", onSave: async (input) => { await gate; setValue({ ...value, ...input }); }, onAppearanceChange: async () => {}, onClose: () => {} });
  }
  await show(createElement(Harness)); await type(field(body(), "Name"), "Saved name"); await submit(body()); await click(button(body(), "Back"));
  expect(body().textContent).toContain("Wait for the current save"); expect(field<HTMLInputElement>(body(), "Name").value).toBe("Saved name");
  await settled(release); await openSection(body(), "Instructions"); expect(body().textContent).not.toContain("Discard unsaved changes?"); expect(body().textContent).toContain("Instructions (system prompt)");
});
test("bot connections contain grants and link to the account's own connection pages", async () => {
  const onAccount = vi.fn();
  await show(createElement(BotSettings, { bot, motion: "idle", initialSection: "connections", onAccount, onSave: async () => {}, onAppearanceChange: async () => {}, onClose: () => {} }));
  expect(body().textContent).toContain("This bot"); expect(body().textContent).not.toContain("New MCP server"); expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/secrets")).toBe(false);
  await click(button(body(), "Manage account connections")); expect(onAccount).toHaveBeenCalledWith("connections");
});
test("account connections and secrets are separate pages without bot grants", async () => {
  await show(createElement(RouterProvider, { router: accountRouter(settingsPath("connections")) }));
  expect(body().textContent).toContain("These resources belong to your account"); expect(body().textContent).not.toContain("This bot");
  await click(navLink("secrets")); expect(body().textContent).toContain("stored encrypted"); expect(body().textContent).not.toContain("MCP servers");
});
test("account secrets stay uncontrolled and leaving an unsaved secret asks first", async () => {
  const router = accountRouter(settingsPath("secrets"));
  await show(createElement(RouterProvider, { router }));
  await click(button(body(), "Add secret")); await type(field(body(), "Secret name"), "Example"); await type(field(body(), "Value"), "sensitive-draft");
  expect(field<HTMLInputElement>(body(), "Value").getAttribute("value")).toBeNull(); expect(JSON.stringify(client.getQueryCache().getAll().map((q) => q.state.data))).not.toContain("sensitive-draft");
  await click(navLink("connections")); expect(body().textContent).toContain("Discard unsaved changes?");
  await click(button(body(), "Keep editing")); expect(router.state.location.pathname).toBe(settingsPath("secrets")); expect(field(body(), "Secret name")).toBeTruthy();
  await click(navLink("connections")); await click(button(body(), "Discard changes"));
  expect(router.state.location.pathname).toBe(settingsPath("connections")); expect(body().querySelector('input[type="password"]')).toBeNull();
});
test("routine navigation guards dirty configuration and clears a once-shown webhook secret", async () => {
  answers[`/api/bots/${botId}/integrations/webhook/rotate`] = { provider: "webhook", secret: "shown-once", secretId: id, maxBodyBytes: 65536 };
  await show(createElement(BotSettings, { bot, motion: "idle", initialSection: "routines", initialRoutine: id, onSave: async () => {}, onAppearanceChange: async () => {}, onClose: () => {} }));
  await type(field(body(), "Name"), "Draft routine"); await click(button(body(), "History")); expect(body().textContent).toContain("Discard unsaved changes?");
  await click(button(body(), "Discard changes")); expect(body().textContent).toContain("No runs yet"); await click(button(body(), "Webhook")); await click(button(body(), "Rotate secret")); expect(body().querySelector("output")?.textContent).toBe("shown-once");
  await openSection(body(), "General"); await openSection(body(), "Routines"); expect(body().querySelector("output")).toBeNull();
  expect(JSON.stringify(client.getQueryCache().getAll().map((q) => q.state.data))).not.toContain("shown-once");
});
test("remote bots have endpoint and display settings, editable instructions sent to the agent, and routines like any bot", async () => {
  const remote: Bot = { ...bot, runtime: { kind: "agui_remote", endpointUrl: "https://agent.example/" } };
  await show(createElement(BotSettings, { bot: remote, motion: "idle", initialSection: "runtime", onSave: async () => {}, onAppearanceChange: async () => {}, onClose: () => {} }));
  expect(field<HTMLInputElement>(body(), "Agent endpoint URL").value).toBe("https://agent.example/"); expect(body().textContent).not.toContain("Thinking level"); expect(body().textContent).not.toContain("Model override");
  await openSection(body(), "Instructions"); expect(body().textContent).toContain("sends these instructions to the external agent"); expect(body().querySelector("textarea")).not.toBeNull();
  await openSection(body(), "Routines"); expect(body().textContent).toContain("Create routine");
});
test("confirming routine deletion also discards its draft without a second confirmation", async () => {
  answers[`/api/routines/${id}`] = {};
  await show(createElement(BotSettings, { bot, motion: "idle", initialSection: "routines", initialRoutine: id, onSave: async () => {}, onAppearanceChange: async () => {}, onClose: () => {} }));
  await type(field(body(), "Name"), "Unsaved routine"); await click(button(body(), "Delete routine"));
  expect(body().textContent).toContain("discard its unsaved changes"); answers["/api/routines"] = { schedules: [] }; await click(button(body(), "Confirm delete"));
  expect(body().textContent).toContain("No routines yet"); expect(body().textContent).not.toContain("Discard unsaved changes?");
});
test("closing the appearance popover does not discard an unrelated name draft", async () => {
  await show(createElement(BotSettings, { bot, motion: "idle", initialSection: "general", onSave: async () => {}, onAppearanceChange: async () => {}, onClose: () => {} }));
  await type(field(body(), "Name"), "Draft name"); await click(button(body(), "Edit appearance")); expect(body().textContent).toContain("Appearance studio");
  await click(button(body(), "Edit appearance")); expect(body().textContent).not.toContain("Appearance studio"); expect(body().textContent).not.toContain("Discard unsaved changes?");
  await click(button(body(), "Back")); expect(body().textContent).toContain("Discard unsaved changes?");
});
test("saving a routine returns to its list without the busy navigation guard", async () => {
  answers[`/api/routines/${id}`] = { schedule: { ...routine, name: "Saved routine" } };
  await show(createElement(BotSettings, { bot, motion: "idle", initialSection: "routines", initialRoutine: id, onSave: async () => {}, onAppearanceChange: async () => {}, onClose: () => {} }));
  await type(field(body(), "Name"), "Saved routine"); answers["/api/routines"] = { schedules: [{ ...routine, name: "Saved routine" }] }; await submit(body());
  expect(body().querySelector("form")).toBeNull(); expect(body().textContent).not.toContain("Wait for the current save"); expect(button(body(), "Open routine Saved routine")).toBeTruthy();
});
