export function UnreadDot() {
  return <>
    <span aria-hidden="true" className="size-2 shrink-0 self-center rounded-full bg-primary" />
    <span className="sr-only">Unread</span>
  </>;
}

export function UnreadChatCount({ count }: { count: number }) {
  return count > 0 ? <span className="shrink-0 rounded-full bg-primary/15 px-1.5 text-xs font-semibold text-primary">
    {count}<span className="sr-only"> unread {count === 1 ? "chat" : "chats"}</span>
  </span> : null;
}
