export type ChannelMention = { botId: string; name: string; start: number; end: number };

export const EVERYONE_MENTION = "@everyone";

// Stored tags freeze the display name and carry the bot's UUID separately.
const tagPattern = /@\[([^\]\r\n]+)\]\(bot:([a-fA-F\d]{8}(?:-[a-fA-F\d]{4}){3}-[a-fA-F\d]{12})\)/g;

export function mentionTag(name: string, botId: string): string {
  const label = name.replaceAll("[", "［").replaceAll("]", "］").replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
  return `@[${label || "Bot"}](bot:${botId.toLowerCase()})`;
}

export function channelMentions(text: string): ChannelMention[] {
  return Array.from(text.matchAll(tagPattern), (match) => ({
    botId: match[2]!.toLowerCase(),
    name: match[1]!,
    start: match.index,
    end: match.index + match[0].length,
  }));
}

export function plainMentionText(text: string): string {
  return text.replace(tagPattern, (_tag, name: string) => `@${name}`);
}

function isAddressBoundary(text: string, end: number): boolean {
  return !/^[\p{L}\p{N}\p{M}\p{Pc}\p{Pd}'’]/u.test(text.slice(end));
}

const addressSpacing = /^[\s,;:、，；：&＆+]+/u;
const addressConjunction = /^and(?=[\s@])/iu;

function skipAddressSpacing(text: string, start: number): number {
  return start + (addressSpacing.exec(text.slice(start))?.[0].length ?? 0);
}

function nextRecipient(text: string, end: number): number {
  const start = skipAddressSpacing(text, end);
  const conjunction = addressConjunction.exec(text.slice(start));
  return conjunction ? skipAddressSpacing(text, start + conjunction[0].length) : start;
}

export function leadingAddress(text: string): { mentions: ChannelMention[]; everyone: boolean; end: number } {
  const tags = channelMentions(text);
  const mentions: ChannelMention[] = [];
  let tagIndex = 0;
  let everyone = false;
  let end = 0;
  let start = text.length - text.trimStart().length;
  while (text[start] === "@") {
    const tag = tags[tagIndex];
    const everyoneEnd = start + EVERYONE_MENTION.length;
    if (tag?.start === start) {
      mentions.push(tag);
      tagIndex++;
      end = tag.end;
    } else if (text.slice(start, everyoneEnd).toLowerCase() === EVERYONE_MENTION && isAddressBoundary(text, everyoneEnd)) {
      everyone = true;
      end = everyoneEnd;
    } else {
      break;
    }
    start = nextRecipient(text, end);
  }
  return { mentions, everyone, end: end === 0 ? 0 : skipAddressSpacing(text, end) };
}

type Member = { botId: string; name: string };

export function typedAddress(members: readonly Member[], text: string): string[] {
  const addressed = new Set<string>();
  const names = members.map(({ botId, name }) => ({ botId, name: name.toLowerCase(), length: name.length }))
    .filter(({ length }) => length > 0)
    .sort((a, b) => b.length - a.length);
  let start = text.length - text.trimStart().length;
  while (text[start] === "@") {
    const nameStart = start + 1;
    const matches = names.filter(({ name, length }) =>
      isAddressBoundary(text, nameStart + length) && text.slice(nameStart, nameStart + length).toLowerCase() === name);
    const [first, second] = matches;
    if (!first || first.length === second?.length) break;
    addressed.add(first.botId);
    start = nextRecipient(text, nameStart + first.length);
  }
  return [...addressed];
}

export function addressedBots(eligible: readonly Member[], text: string): string[] {
  const { mentions, everyone } = leadingAddress(text);
  const roster = new Map(eligible.map(({ botId }) => [botId.toLowerCase(), botId]));
  const picked = new Set<string>();
  for (const { botId } of mentions) {
    const id = roster.get(botId);
    if (id !== undefined) picked.add(id);
  }
  if (everyone) for (const id of roster.values()) picked.add(id);
  return picked.size > 0 || everyone ? [...picked] : typedAddress(eligible, text);
}

const resumeCue = /^(?:continue|resume|carry\s+on|keep\s+going|pick\s+(?:it\s+)?back\s+up|pick\s+up\s+where\s+we\s+left\s+off)/iu;
const adjustmentCue = /^(?:actually|instead|correction|also|make\s+it|use\s+that|go\s+with|do\s+that|that\s+works|same\s+as\s+before|one\s+more\s+thing)/iu;
const acknowledgmentCue = /^(?:yes|no|ok(?:ay)?|sure|thanks|got\s+it|sounds\s+good)(?=$|\s*[,.!?:;]|\s+please(?:$|[\s,.!?:;]))/iu;

export function followUpKind(text: string): "continue" | "follow_up" | null {
  const display = plainMentionText(text).trim().replace(/^please(?:\s+|,\s*)/iu, "");
  const resume = resumeCue.exec(display);
  if (resume && isAddressBoundary(display, resume[0].length)) return "continue";
  const adjustment = adjustmentCue.exec(display);
  if ((adjustment && isAddressBoundary(display, adjustment[0].length)) || acknowledgmentCue.test(display)) return "follow_up";
  return null;
}
