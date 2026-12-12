interface BotActivity {
  id: string;
  lastActivityAt: string | null;
}

/**
 * The ids of the bots, other than the open one, that have a message newer than in `before`.
 * A bot that was not in `before` is new to the list, not a bot that got a message.
 */
export function botsWithNewMessages(
  before: readonly BotActivity[],
  after: readonly BotActivity[],
  openBotId: string,
): string[] {
  const previous = new Map(before.map((bot) => [bot.id, bot.lastActivityAt]));
  return after
    .filter((bot) => {
      if (bot.id === openBotId || bot.lastActivityAt === null || !previous.has(bot.id)) return false;
      const was = previous.get(bot.id);
      return was === null || was === undefined || Date.parse(bot.lastActivityAt) > Date.parse(was);
    })
    .map((bot) => bot.id);
}
