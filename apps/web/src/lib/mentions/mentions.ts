import { channelMentions, mentionTag } from "@ownbot/contracts";

/** A member picked from the @ list: the text shows "@Name"; the message carries its tag. */
export interface PickedMention { name: string; botId: string }

/**
 * The "@…" the caret is in, if any: an "@" at the start or after a space, then no space up to the
 * caret. `start` is where the "@" is.
 */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const match = /(?:^|\s)@([^\s@]*)$/u.exec(before);
  return match ? { start: caret - match[1]!.length - 1, query: match[1]! } : null;
}

/** The members (and @everyone) that the query names, by the start of their name, any case. */
export function mentionOptions(members: readonly PickedMention[], query: string, everyone = true): ({ kind: "member"; member: PickedMention } | { kind: "everyone" })[] {
  const lower = query.toLowerCase();
  const found = members.filter((member) => member.name.toLowerCase().startsWith(lower)).map((member) => ({ kind: "member" as const, member }));
  return everyone && members.length > 1 && "everyone".startsWith(lower) ? [...found, { kind: "everyone" as const }] : found;
}

/** Puts "@Name " in place of the "@…" at `start` up to the caret. */
export function insertMention(text: string, start: number, caret: number, label: string): { text: string; caret: number } {
  const inserted = `@${label} `;
  return { text: text.slice(0, start) + inserted + text.slice(caret).replace(/^ /u, ""), caret: start + inserted.length };
}

/**
 * The text to send: each picked "@Name" that is still in the text becomes its tag, the first
 * untagged one for each pick, so the server knows exactly which bot was meant even when two names
 * look alike. "@everyone" stays text.
 */
export function wireText(text: string, picks: readonly PickedMention[]): string {
  let out = text;
  for (const pick of picks) {
    const plain = `@${pick.name}`;
    let from = 0;
    for (;;) {
      const at = out.indexOf(plain, from);
      if (at < 0) break;
      const after = out.charAt(at + plain.length);
      const inTag = out.charAt(at + 1) === "[";
      if (!inTag && !/[\p{L}\p{N}_'’-]/u.test(after)) { out = out.slice(0, at) + mentionTag(pick.name, pick.botId) + out.slice(at + plain.length); break; }
      from = at + plain.length;
    }
  }
  return out;
}

/** A message's text in parts: plain text and the bots its tags name. */
export function mentionParts(text: string): ({ kind: "text"; text: string } | { kind: "mention"; name: string; botId: string })[] {
  const parts: ({ kind: "text"; text: string } | { kind: "mention"; name: string; botId: string })[] = [];
  let at = 0;
  for (const mention of channelMentions(text)) {
    if (mention.start > at) parts.push({ kind: "text", text: text.slice(at, mention.start) });
    parts.push({ kind: "mention", name: mention.name, botId: mention.botId });
    at = mention.end;
  }
  if (at < text.length) parts.push({ kind: "text", text: text.slice(at) });
  return parts;
}

