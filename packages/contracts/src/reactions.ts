import { z } from "zod";

/**
 * The only emoji a message reaction may use; the server rejects anything else. Matched exactly:
 * "❤️" is U+2764 U+FE0F, and a bare U+2764 is a different (rejected) string.
 */
export const REACTION_EMOJIS = [
  "\u{1F44D}", // 👍
  "\u{1F44E}", // 👎
  "\u2764\uFE0F", // ❤️
  "\u{1F602}", // 😂
  "\u{1F62E}", // 😮
  "\u{1F389}", // 🎉
] as const;

export type ReactionEmoji = (typeof REACTION_EMOJIS)[number];

export function isReactionEmoji(value: string): value is ReactionEmoji {
  return (REACTION_EMOJIS as readonly string[]).includes(value);
}

export const ReactionEmojiSchema = z.string().refine(isReactionEmoji, { message: "unknown emoji" });
export const AddReactionBodySchema = z.object({ emoji: ReactionEmojiSchema }).strict();
export const ReactionSchema = z.object({ emoji: z.string(), count: z.number(), reacted: z.boolean() });
export const ReactionsResponseSchema = z.object({ reactions: z.array(ReactionSchema) });
export type Reaction = z.infer<typeof ReactionSchema>;
