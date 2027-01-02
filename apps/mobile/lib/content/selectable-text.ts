import { plainMarkdown } from "@ownbot/contracts";

/** Bot Markdown as the plain text a person reads, for the Select text sheet. */
export function selectableText(markdown: string): string {
  return plainMarkdown([{ text: markdown }])[0]?.text ?? markdown;
}
