import type { channelTasks } from "../schema.ts";
import type { ChannelMessageRow } from "./channels.ts";

/** A channel task row, and with its request message; shared by the channel repos without an import cycle. */
export type ChannelTaskRow = typeof channelTasks.$inferSelect;
export type ChannelTaskWithRequest = ChannelTaskRow & { request: ChannelMessageRow };
