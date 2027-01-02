import { CreateBotBodySchema, UpdateBotBodySchema, type BotRecord } from "@ownbot/contracts";
import { expect, test, vi } from "vitest";
import type { HostRequest } from "../api/host";
import { HostResponseError } from "../api/json";
import { listBotProviders } from "./api";
import { botBody, botForm, botPatch, botProviderOptions, formProblem, keepsKey, saveProblem, testedAgentForm } from "./form";

const record: BotRecord = {
  id: "00000000-0000-4000-8000-000000000001", name: "Garden assistant", title: "", description: "Plants", instructions: "Be brief.",
  color: "#123456", avatar: null, modelId: null, thinkingLevel: "high", reasoningDisplay: "on", pinned: false, position: 0, memoryLimit: 50,
  memoryReviewInterval: 0, archivedAt: null, createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
  runtime: { kind: "cli", provider: "claude" },
} as BotRecord;
const remote = { ...record, runtime: { kind: "agui_remote", endpointUrl: "https://agent.example.com/run",
  secretId: "00000000-0000-4000-8000-000000000009", secretHeader: "Authorization" } } as BotRecord;

test("builds bodies the server accepts for a provider bot and a remote agent", () => {
  expect(CreateBotBodySchema.safeParse(botBody(botForm(record))).error).toBeUndefined();
  expect(CreateBotBodySchema.safeParse(botBody(botForm(remote))).error).toBeUndefined();
});

test("sends only changed fields", () => {
  const saved = botForm(record);
  expect(botPatch(saved, { ...saved })).toEqual({});
  const patch = botPatch(saved, { ...saved, name: " Garden ", thinkingLevel: "", provider: "codex" });
  expect(patch).toEqual({ name: "Garden", thinkingLevel: null, runtime: { kind: "cli", provider: "codex" } });
  expect(UpdateBotBodySchema.safeParse(patch).error).toBeUndefined();
});

test("member bot provider choices use the server's workspace access and retain the saved provider on edit", async () => {
  const request = vi.fn<HostRequest>(async () => Response.json({ providers: [
    { id: "claude", name: "Claude Code", access: "unavailable" },
    { id: "mistral", name: "Mistral", access: "owner_subscription" },
    { id: "pi", name: "Pi", access: "unavailable", personal: "connecting" },
    { id: "grok", name: "Grok", access: "host" },
    { id: "opencode", name: "OpenCode", access: "shared" },
    { id: "cursor", name: "Cursor", access: "own_sign_in", personal: "ready" },
    { id: "cline", name: "Cline", access: "owner_api_key" },
  ] }));
  const signal = new AbortController().signal;
  const offered = await listBotProviders(request, true, signal);
  expect(request).toHaveBeenCalledWith("/api/me/providers", expect.objectContaining({ signal }));
  expect(offered).toEqual(["mistral", "grok", "opencode", "cursor", "cline"]);
  expect(botProviderOptions(offered, null, true).map(({ value }) => value)).toEqual(offered);
  const saved = botForm(record);
  const options = botProviderOptions(offered, saved.provider, true);
  expect(options.map(({ value }) => value)).toEqual(["claude", ...offered]);
  expect(options[0]?.label).toMatch(/unavailable/i);
  expect(botPatch(saved, { ...saved, description: "Updated" })).toEqual({ description: "Updated" });
});

test("a saved key is kept only for the origin it was saved for", () => {
  const saved = botForm(remote);
  expect(keepsKey(saved, { ...saved, endpointUrl: "https://agent.example.com/other" })).toBe(true);
  expect(keepsKey(saved, { ...saved, endpointUrl: "https://elsewhere.example.com/run" })).toBe(false);
  expect(keepsKey(saved, { ...saved, endpointUrl: "agent" })).toBe(false);
  expect(keepsKey(saved, { ...saved, secretId: null })).toBe(false);
});

test("names what is missing before a save", () => {
  expect(formProblem(botForm())).toBe("Enter a name.");
  expect(formProblem({ ...botForm(), name: "A" })).toBe("Choose a provider to run this bot.");
  expect(formProblem({ ...botForm(), name: "A", kind: "agui_remote" })).toBe("Enter the agent's address.");
  expect(formProblem(botForm(record))).toBeUndefined();
});

test("explains a refused address without showing the server's text", () => {
  expect(saveProblem(new HostResponseError(400, "invalid_endpoint_url", "fragment_not_allowed"))).toBe("Remove the part of the address after #.");
  expect(saveProblem(new HostResponseError(400, "invalid_endpoint_url", "other"))).toBe("OwnBot refused this address.");
  expect(saveProblem(new Error("socket"))).toBe("Could not save. Check your connection and try again.");
});

test("a new external agent takes its name from a passing test of the address and key in the form", () => {
  const form = { ...botForm(), kind: "agui_remote" as const, endpointUrl: " https://agent.example/ ", modelId: "typed-before", instructions: "Typed before." };
  const passed = { endpointUrl: "https://agent.example/", secretHeader: "Authorization", keyText: "key", identity: { name: "Ledger Agent", description: "Tracks expenses." } };
  const named = testedAgentForm(form, "key", passed);
  expect(named).toMatchObject({ name: "Ledger Agent", description: "Tracks expenses.", title: "", instructions: "", modelId: "" });
  expect(CreateBotBodySchema.safeParse(botBody(named!)).success).toBe(true);
  expect(testedAgentForm(form, "key", { ...passed, identity: undefined })).toMatchObject({ name: "Agent at agent.example", description: "" });
  expect(testedAgentForm(form, "other key", passed)).toBeUndefined();
  expect(testedAgentForm({ ...form, endpointUrl: "https://other.example/" }, "key", passed)).toBeUndefined();
  expect(testedAgentForm({ ...form, secretHeader: "X-Api-Key" }, "key", passed)).toBeUndefined();
  expect(testedAgentForm(form, "key", undefined)).toBeUndefined();
});
