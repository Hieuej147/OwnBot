import { createElement } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Bot } from "../../../lib/bots/types";
import { mount, settled, button, click, type, submit, type Mounted } from "../connectors/test-dom.ts";
import { DraftGuard } from "../../account/draft-guard.tsx";
import MessagingSection from "./messaging-section.tsx";

const bot = { id: "33333333-3333-4333-8333-333333333333", runtime: { kind: "cli", provider: null } } as Bot;
let mounted: Mounted | undefined;
let providers: string[];
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const path = String(input);
  return { ok: true, status: 200, json: async () => path.includes("/integrations") ? { providers, integrations: [] } : path.endsWith("/bindings") ? { bindings: [] } : { deliveries: [] } } as Response;
});
beforeEach(() => { providers = []; vi.stubGlobal("fetch", fetchMock); });
afterEach(() => { mounted?.unmount(); mounted = undefined; vi.unstubAllGlobals(); fetchMock.mockClear(); });
test("disabled deployment shows no credential or allowlist controls", async () => {
  mounted = await mount(createElement(MessagingSection, { bot })); await settled(() => {});
  expect(mounted.container.textContent).toContain("Messaging is disabled");
  expect(mounted.container.querySelector("form")).toBeNull();
});
test("enabled providers use uncontrolled password inputs and explicit reply opt-in", async () => {
  providers = ["slack", "teams"];
  mounted = await mount(createElement(MessagingSection, { bot })); await settled(() => {});
  expect(mounted.container.querySelectorAll('input[type="password"]')).toHaveLength(3);
  for (const input of mounted.container.querySelectorAll("input")) expect(input.value).toBe("");
  expect(mounted.container.textContent).toContain("Replies require a separate opt-in");
  await click(button(mounted.container, "Refresh status"));
  expect(mounted.container.textContent).toContain("never retried automatically");
});
test("remote bots load messaging settings like CLI bots", async () => {
  mounted = await mount(createElement(MessagingSection, { bot: { ...bot, runtime: { kind: "agui_remote", endpointUrl: "https://agent.example" } } }));
  expect(fetchMock).toHaveBeenCalled();
  expect(mounted.container.textContent).not.toContain("available for CLI bots");
});
test("saving Slack credentials keeps a separate unsaved Teams credential draft guarded", async () => {
  providers = ["slack", "teams"]; vi.stubGlobal("FormData", window.FormData);
  mounted = await mount(createElement(DraftGuard, null, createElement(MessagingSection, { bot })));
  const container = mounted.container;
  await type(container.querySelector<HTMLInputElement>('[name="clientSecret"]')!, "unsaved-teams-secret");
  const signing = container.querySelector<HTMLInputElement>('[name="signingSecret"]')!;
  await type(signing, "saved-slack-secret"); await type(container.querySelector<HTMLInputElement>('[name="botToken"]')!, "saved-slack-token");
  await submit(container);
  expect(signing.value).toBe("");
  expect(container.querySelector<HTMLInputElement>('[name="clientSecret"]')!.value).toBe("unsaved-teams-secret");
  const event = new window.Event("beforeunload", { cancelable: true }); window.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
});
