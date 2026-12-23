import {
  CHANNEL_ADD_MEMBER_TOOL, CHANNEL_FORGET_MEMORY_TOOL, CHANNEL_MEMORY_LIMIT, CHANNEL_MEMORY_MAX_CHARACTERS, CHANNEL_REMEMBER_TOOL,
  CHANNEL_REMOVE_MEMBER_TOOL, CHANNEL_SET_INSTRUCTIONS_TOOL, CREATE_CHANNEL_TOOL, UPDATE_CHANNEL_TOOL,
  ChannelMemberInputSchema, ChannelMemoryTextInputSchema, ChannelSetInstructionsInputSchema, CreateChannelInputSchema, UpdateChannelInputSchema,
} from "@ownbot/contracts";
import { currentChannelTask, forgetChannelMemory, getChannelForUser, saveChannelMemory } from "@ownbot/db";
import { ChannelError, createChannelService } from "../../services/channels.ts";
import { defineTool } from "../define-tool.ts";
import { ToolRefusedError } from "../types.ts";
import type { ToolContext } from "../types.ts";

const REPLY_TURN = "Use the regular response to answer the member. Group administration and memory tools are disabled in reply turns.";
const PERSON_ONLY = "Available during group work initiated by a person, including delegated parts of that work.";

export async function groupTask(context: ToolContext, personOnly: boolean) {
  const task = await currentChannelTask(context.db, { userId: context.userId, threadId: context.threadId, runId: context.runId });
  if (!task || task.recipientBotId !== context.botId) throw new ToolRefusedError("Start from an active assignment in the group.");
  if (task.kind === "reply") throw new ToolRefusedError(REPLY_TURN);
  if (personOnly && task.rootInitiator !== "person") throw new ToolRefusedError("Ask the person to request this action in the group.");
  const channel = await getChannelForUser(context.db, { userId: context.userId, channelId: task.channelId });
  if (!channel?.members.some(({ botId }) => botId === task.recipientBotId)) throw new ToolRefusedError("Your group membership is no longer active.");
  if (channel.archivedAt) throw new ToolRefusedError("Restore the group before managing it.");
  return task;
}

function refusal(error: unknown): never {
  if (!(error instanceof ChannelError)) throw error;
  switch (error.code) {
    case "not_found": throw new ToolRefusedError("The group or bot was not found. Use ids from list_channels and list_agents.");
    case "bot_archived": throw new ToolRefusedError("That bot is archived.");
    case "channel_member_limit": throw new ToolRefusedError("The group already has the most bots it can hold.");
    case "lead_not_member": throw new ToolRefusedError("The lead must be a member of the group.");
    case "channel_archived": throw new ToolRefusedError("The group is archived.");
    default: throw new ToolRefusedError("The group could not be changed.");
  }
}

export const channelRemember = defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_REMEMBER_TOOL,
  description: `Save one durable fact for every group member to keep, up to ${CHANNEL_MEMORY_MAX_CHARACTERS} characters. Save the same text again to keep one copy. A group keeps at most ${CHANNEL_MEMORY_LIMIT} memories. This writes immediately.`,
  inputSchema: ChannelMemoryTextInputSchema,
  intent: "write",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute({ text }, permit, context) {
    const { effect } = context;
    if (!effect) throw new ToolRefusedError("This call has no recorded effect.");
    const task = await groupTask(context, false);
    context.signal.throwIfAborted();
    context.redeem(permit);
    const result = await saveChannelMemory(context.db, { userId: context.userId, channelId: task.channelId, text, botId: task.recipientBotId, operationId: `memory:${effect.id}` });
    switch (result.status) {
      case "saved": case "existing": case "replayed": return { accepted: true };
      case "limit": throw new ToolRefusedError(`The group already keeps ${CHANNEL_MEMORY_LIMIT} memories. Ask the person which one to forget.`);
      case "channel_archived": throw new ToolRefusedError("The group is archived.");
      default: throw new ToolRefusedError("The group was not found.");
    }
  },
});

export const channelForgetMemory = defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_FORGET_MEMORY_TOOL,
  description: "Delete one saved group memory when the person asks the group to forget it. Give its text as the group data lists it.",
  inputSchema: ChannelMemoryTextInputSchema,
  intent: "write",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute({ text }, permit, context) {
    const task = await groupTask(context, false);
    context.signal.throwIfAborted();
    context.redeem(permit);
    if (!await forgetChannelMemory(context.db, { userId: context.userId, channelId: task.channelId, text })) throw new ToolRefusedError("No memory matches that text.");
    return { accepted: true };
  },
});

export const channelAddMember = defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_ADD_MEMBER_TOOL,
  description: `Add a bot to your current group and return the roster. Find its agentId with list_agents. ${PERSON_ONLY}`,
  inputSchema: ChannelMemberInputSchema,
  intent: "write",
  describe: (args, context) => ({ threadId: context.threadId, recipientBotId: args.agentId.toLowerCase() }),
  async execute({ agentId }, permit, context) {
    const task = await groupTask(context, true);
    context.signal.throwIfAborted();
    context.redeem(permit);
    try {
      const channel = await createChannelService(context.db).addMember(context.userId, task.channelId, agentId.toLowerCase());
      return { accepted: true, members: channel.members.map(({ botId, name }) => ({ botId, name })) };
    } catch (error) { return refusal(error); }
  },
});

export const channelRemoveMember = defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_REMOVE_MEMBER_TOOL,
  description: `Remove another bot from your current group and return the remaining roster. Use the member ID in the task data. Its open group work stops. ${PERSON_ONLY}`,
  inputSchema: ChannelMemberInputSchema,
  intent: "write",
  describe: (args, context) => ({ threadId: context.threadId, recipientBotId: args.agentId.toLowerCase() }),
  async execute({ agentId }, permit, context) {
    const task = await groupTask(context, true);
    const botId = agentId.toLowerCase();
    if (botId === task.recipientBotId) throw new ToolRefusedError("Ask the person to remove you from the group settings.");
    context.signal.throwIfAborted();
    context.redeem(permit);
    try {
      const service = createChannelService(context.db);
      await service.removeMember(context.userId, task.channelId, botId);
      const channel = await service.get(context.userId, task.channelId);
      return { accepted: true, members: channel.members.map(({ botId, name }) => ({ botId, name })) };
    } catch (error) {
      if (error instanceof ChannelError && error.code === "not_found") throw new ToolRefusedError("Choose a bot from this group's current roster.");
      return refusal(error);
    }
  },
});

export const channelSetInstructions = defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_SET_INSTRUCTIONS_TOOL,
  description: `Replace the group's entire standing instructions. Include any existing lines that should stay. An empty string clears the instructions. ${PERSON_ONLY}`,
  inputSchema: ChannelSetInstructionsInputSchema,
  intent: "write",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute({ instructions }, permit, context) {
    const task = await groupTask(context, true);
    context.signal.throwIfAborted();
    context.redeem(permit);
    try {
      await createChannelService(context.db).update(context.userId, task.channelId, { instructions });
      return { accepted: true };
    } catch (error) { return refusal(error); }
  },
});

/** Outside a group task only: inside one, the group tools change the group the person is in. */
async function outsideGroupTask(context: ToolContext): Promise<void> {
  if (await currentChannelTask(context.db, { userId: context.userId, threadId: context.threadId, runId: context.runId })) {
    throw new ToolRefusedError("Inside a group task, use the group tools (channel_add_member, channel_set_instructions).");
  }
}

export const createChannelTool = defineTool({
  surfaces: ["chat", "routine", "group"],
  area: "bots", exposure: "deferred",
  name: CREATE_CHANNEL_TOOL,
  description: "Create a group: a shared chat where member bots take requests and work together. Give the member ids from list_agents, isolated true to keep what members learn in the group, and, optionally, the lead that routes requests that name no member (the first member when omitted is not assumed: without a lead, requests must name members). Returns the group.",
  inputSchema: CreateChannelInputSchema,
  intent: "write",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute({ name, instructions, memberAgentIds, leadAgentId, isolated }, permit, context) {
    await outsideGroupTask(context);
    context.signal.throwIfAborted();
    context.redeem(permit);
    const service = createChannelService(context.db);
    const created = await service.create(context.userId, name, isolated ?? false);
    try {
      for (const botId of new Set(memberAgentIds.map((id) => id.toLowerCase()))) await service.addMember(context.userId, created.id, botId);
      const body = { ...(instructions ? { instructions } : {}), ...(leadAgentId ? { leadBotId: leadAgentId.toLowerCase() } : {}) };
      const channel = Object.keys(body).length > 0 ? await service.update(context.userId, created.id, body) : await service.get(context.userId, created.id);
      return { channelId: channel.id, name: channel.name, leadBotId: channel.leadBotId, isolated: channel.isolated, members: channel.members.map(({ botId, name: member }) => ({ botId, name: member })) };
    } catch (error) {
      // The group exists without the part that failed: archive it so a corrected call starts clean.
      await service.update(context.userId, created.id, { archived: true });
      return refusal(error);
    }
  },
});

export const updateChannelTool = defineTool({
  surfaces: ["chat", "routine", "group"],
  area: "bots", exposure: "deferred",
  name: UPDATE_CHANNEL_TOOL,
  description: "Change or archive a group from list_channels. Pass only the values to change: name, instructions, members to add or remove (their open work there stops), the lead (null for none), isolated (keep what members learn in the group), or archived (true stops its work, false brings it back). Returns the group.",
  inputSchema: UpdateChannelInputSchema,
  intent: "write",
  describe: (args, context) => ({ threadId: context.threadId, channelId: args.channelId.toLowerCase() }),
  async execute({ channelId: rawId, name, instructions, addMemberAgentIds, removeMemberAgentIds, leadAgentId, archived, isolated }, permit, context) {
    await outsideGroupTask(context);
    context.signal.throwIfAborted();
    context.redeem(permit);
    const service = createChannelService(context.db);
    const channelId = rawId.toLowerCase();
    try {
      for (const botId of new Set((addMemberAgentIds ?? []).map((id) => id.toLowerCase()))) await service.addMember(context.userId, channelId, botId);
      for (const botId of new Set((removeMemberAgentIds ?? []).map((id) => id.toLowerCase()))) {
        await service.removeMember(context.userId, channelId, botId).catch((error: unknown) => {
          if (!(error instanceof ChannelError && error.code === "not_found")) throw error;
        });
      }
      const body = {
        ...(name !== undefined ? { name } : {}), ...(instructions !== undefined ? { instructions } : {}),
        ...(leadAgentId !== undefined ? { leadBotId: leadAgentId?.toLowerCase() ?? null } : {}), ...(archived !== undefined ? { archived } : {}), ...(isolated !== undefined ? { isolated } : {}),
      };
      const channel = Object.keys(body).length > 0 ? await service.update(context.userId, channelId, body) : await service.get(context.userId, channelId);
      return { channelId: channel.id, name: channel.name, leadBotId: channel.leadBotId, archived: channel.archivedAt !== null, isolated: channel.isolated, members: channel.members.map(({ botId, name: member }) => ({ botId, name: member })) };
    } catch (error) { return refusal(error); }
  },
});
