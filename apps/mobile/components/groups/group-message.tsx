import { isOpenTask, mentionParts, routingText, taskStatusText } from "@ownbot/client-core";
import { plainMentionText, type ChannelMessage, type ChannelTask } from "@ownbot/contracts";
import { memo } from "react";
import { Pressable, View } from "react-native";
import { Text } from "../shared/text";
import type { Inbox } from "../../lib/inbox/inbox";
import { Attachments } from "../chat/attachments";
import { BotMarkdown } from "../content/markdown";
import { BotAvatar } from "../shared/bot-avatar";
import { Icon } from "../shared/icon";

export const authorName = ({ author }: ChannelMessage) => author.name ?? "You";
const menuActions = [{ name: "longpress", label: "Message options" }];

export const GroupMessage = memo(function GroupMessage({ message, replied, bots, open, hasMembers, stopping, nameOf, onOptions, onStop }: {
  message: ChannelMessage; replied: ChannelMessage | undefined; bots: Inbox["bots"];
  /** The running work, read more often than the history. It also says who waits for the person. */
  open: readonly ChannelTask[]; hasMembers: boolean; stopping: ReadonlySet<string>; nameOf: (botId: string) => string;
  onOptions: (message: ChannelMessage) => void; onStop: (taskId: string) => void;
}) {
  if (message.kind === "context_reset") return <View className="flex-row items-center gap-3 py-3">
    <View className="h-px flex-1 bg-border" />
    <Text className="text-sm text-muted-foreground">Members read only what comes after</Text>
    <View className="h-px flex-1 bg-border" />
  </View>;
  if (message.kind === "activity") return <Text className="px-4 py-2 text-center text-sm text-muted-foreground">{authorName(message)}: {plainMentionText(message.text)}</Text>;

  const { author } = message;
  const person = author.kind === "person";
  const bot = person ? undefined : bots.find(({ id }) => id === author.botId) ?? { name: author.name, avatar: null };
  const options = () => onOptions(message);
  const routing = routingText(message.routing, hasMembers);
  return <View testID={`group-message-${message.seq}`} className={person ? "my-1.5 items-end" : "flex-row gap-2.5 py-2"}>
    {bot && <BotAvatar bot={bot} size={32} />}
    <View className={person ? "max-w-[85%] items-end gap-1" : "flex-1 gap-1"}>
      {!person && <Text numberOfLines={1} className="font-semibold text-foreground">{author.name}</Text>}
      {message.replyToMessageId && <Text numberOfLines={1} className="border-l-2 border-border pl-2 text-sm text-muted-foreground">
        {replied ? `${authorName(replied)}: ${plainMentionText(replied.text)}` : "A message further up"}
      </Text>}
      {person ? <Text onLongPress={options} accessibilityActions={menuActions} onAccessibilityAction={options}
        className="overflow-hidden rounded-3xl rounded-br-lg border border-border bg-card px-4 py-2.5 text-base text-foreground">
        {mentionParts(message.text).map((part, index) => part.kind === "text" ? part.text : <Text key={index} className="font-semibold">@{part.name}</Text>)}
      </Text> : <Pressable accessible={false} onLongPress={options}>
        <BotMarkdown text={plainMentionText(message.text)} copyMessage={options} menuLabel="Message options" />
      </Pressable>}
      {!!message.attachments?.length && <Attachments files={message.attachments} />}
      {message.tasks.length > 0 && <View className="flex-row flex-wrap gap-1.5">
        {message.tasks.map((asked) => {
          const task = open.find(({ id }) => id === asked.id) ?? { ...asked, waitingForPerson: false };
          const running = isOpenTask(task.status);
          const name = nameOf(task.recipientBotId);
          return <View key={task.id} className={`min-h-8 flex-row items-center gap-1 rounded-full border pl-2.5 ${running ? "pr-1" : "pr-2.5"} ${task.waitingForPerson ? "border-waiting" : "border-border"} bg-card`}>
            <Text className="text-sm text-muted-foreground"><Text className="font-medium text-foreground">{name}</Text> · {taskStatusText(task)}</Text>
            {running && <Pressable accessibilityRole="button" accessibilityLabel={`Stop ${name}`} disabled={stopping.has(task.id)} hitSlop={10}
              onPress={() => onStop(task.id)} className="size-7 items-center justify-center rounded-full active:bg-muted disabled:opacity-50">
              <Icon name="stop" size={14} className="text-foreground" />
            </Pressable>}
          </View>;
        })}
      </View>}
      {routing && <Text className="text-sm text-muted-foreground">{routing}</Text>}
    </View>
  </View>;
});
