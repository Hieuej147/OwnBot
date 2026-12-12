interface SentMessage {
  id: string;
  role: string;
  content: readonly { type: string; text?: string }[];
}

/** The text of the last message this device sent, when the host's history shows that it never arrived. */
export function unsentText(local: readonly SentMessage[], stored: readonly { id: string }[]): string | undefined {
  const last = local.filter((message) => message.role === "user").at(-1);
  if (!last || stored.some((message) => message.id === last.id)) return undefined;
  return last.content.flatMap((part) => part.type === "text" && part.text ? [part.text] : []).join("\n") || undefined;
}
