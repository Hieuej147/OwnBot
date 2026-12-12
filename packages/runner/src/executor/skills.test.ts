import type { AuditRecord } from "@ownbot/adapter-kit";
import { CREATE_SKILL_TOOL, LIST_SKILLS_TOOL, READ_SKILL_FILE_TOOL, READ_SKILL_TOOL, UPDATE_SKILL_TOOL, TOOL_CALL, defaultPolicy } from "@ownbot/contracts";
import type { Db } from "@ownbot/db";
import { expect, test, vi } from "vitest";
import { createActionGateway } from "../gateway/gateway.ts";
import { ApprovalPending, governedTools, runTools } from "../tools/governed.ts";
import { cliPermissions } from "./cli-permissions.ts";

const scope = { userId: "owner", botId: "bot", threadId: "thread", runId: "run", initiator: "person" as const };
const skill = {
  skillId: "f0000000-0000-4000-8000-000000000001", revisionId: "f0000000-0000-4000-8000-000000000002",
  slug: "example", name: "example", description: "Test skill.", number: 1, content: "Pinned content.", contentDigest: "a".repeat(64),
  files: { "notes.txt": Buffer.from("Draft notes").toString("base64"), "image.bin": "AAE=" },
};

function policyAudit() {
  const policy = defaultPolicy();
  const append = vi.fn(async (_record: AuditRecord) => ({ id: crypto.randomUUID() }));
  return { policy, append, gateway: createActionGateway({ audit: { append }, policies: { load: async () => policy }, mode: "always_allow" }) };
}

test("Claude Skill authorizes the pinned identity through a read audit", async () => {
  const { append, gateway } = policyAudit();
  const access = cliPermissions({
    provider: "claude",
    db: {} as Db, scope, gateway, lease: undefined, push: vi.fn(), signal: new AbortController().signal, skills: [skill],
  });
  await expect(access.permission({ requestId: "pinned", tool: "Skill", input: { skill: "ownbot:example" } })).resolves.toMatchObject({ allowed: true });
  expect(append).toHaveBeenCalledWith(expect.objectContaining({
    action: READ_SKILL_TOOL, intent: "read", decision: "allow",
    target: { skillId: skill.skillId, revisionId: skill.revisionId },
  }));
  await expect(access.permission({ requestId: "foreign", tool: "Skill", input: { skill: "foreign:example" } })).resolves.toMatchObject({ allowed: false });
});

test("messaging turns can call the deferred tools and only see pinned skill data", async () => {
  const { gateway, policy, append } = policyAudit();
  const { offered, registry } = runTools({
    policy, connectors: [], cli: true, messagingTurn: true, initiator: "person", mode: "always_allow",
  });
  expect(offered.has(READ_SKILL_TOOL)).toBe(false);
  expect(offered.has(LIST_SKILLS_TOOL)).toBe(false);
  expect(offered.has(CREATE_SKILL_TOOL)).toBe(false);
  expect(offered.has(UPDATE_SKILL_TOOL)).toBe(false);
  expect(registry.some(({ name }) => name === CREATE_SKILL_TOOL || name === UPDATE_SKILL_TOOL)).toBe(false);
  expect(offered.has(TOOL_CALL)).toBe(true);
  let args = "";
  const { tools } = governedTools({
    db: {} as Db, scope, gateway, offered, registry, cli: true, messagingTurn: true, skills: [skill],
    storedArguments: async () => args,
  });
  const catalog = tools.find(({ name }) => name === TOOL_CALL)!;
  const call = (id: string, input: object) => {
    const invocation = { id, arguments: input };
    args = JSON.stringify(invocation);
    return catalog.execute(invocation, { toolCallId: crypto.randomUUID() });
  };
  expect(await call(LIST_SKILLS_TOOL, {})).toMatchObject({ skills: [{ skillId: skill.skillId, revisionId: skill.revisionId }] });
  expect(await call(READ_SKILL_TOOL, { skillId: skill.skillId })).toMatchObject({ content: skill.content, revisionId: skill.revisionId,
    files: [expect.objectContaining({ path: "image.bin", size: 2 }), expect.objectContaining({ path: "notes.txt", size: 11 })] });
  expect(await call(READ_SKILL_FILE_TOOL, { skillId: skill.skillId, path: "notes.txt" })).toMatchObject({ binary: false, content: "Draft notes" });
  const binary = await call(READ_SKILL_FILE_TOOL, { skillId: skill.skillId, path: "image.bin" });
  expect(binary).toMatchObject({ binary: true, size: 2 });
  expect(binary).not.toHaveProperty("content");
  await expect(call(READ_SKILL_TOOL, { skillId: crypto.randomUUID() })).rejects.toThrow("Skill not found.");
  expect(append.mock.calls.map(([event]) => event.intent)).toEqual(["read", "read", "read", "read", "read", "read"]);
});

test("creating a skill asks by default and puts the exact proposed revision on the approval", async () => {
  const { gateway, append } = policyAudit();
  const input = { name: "test-skill", description: "Draft a plan.", body: "Record the next milestone.", files: { "guide.txt": "Example" } };
  const { tools } = governedTools({ db: {} as Db, scope, gateway, storedArguments: async () => JSON.stringify(input) });
  const pending = await tools.find(({ name }) => name === CREATE_SKILL_TOOL)!.execute(input, { toolCallId: "call-skill" });
  expect(pending).toBeInstanceOf(ApprovalPending);
  expect(pending).toMatchObject({ skillPreview: { name: input.name, description: input.description,
    content: `---\nname: "test-skill"\ndescription: "Draft a plan."\n---\n${input.body}`, files: [{ path: "guide.txt", size: 7 }] } });
  expect(append).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: CREATE_SKILL_TOOL, decision: "ask", carriedOut: false,
    target: { skillDigest: expect.stringMatching(/^[a-f0-9]{64}$/) } }));
});
