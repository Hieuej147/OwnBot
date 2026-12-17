export function unreadChatCount(bots: readonly { unreadChats: number }[], unreadGroups = 0): number {
  return bots.reduce((total, bot) => total + bot.unreadChats, unreadGroups);
}
