import { Skeleton } from "../ui/skeleton";

/** Placeholder bubbles while a chat's messages load. */
export default function ChatSkeleton() {
  return (
    <div role="status" aria-label="Loading messages" className="flex flex-col gap-6 py-3">
      <Skeleton className="h-12 w-3/5 self-end rounded-2xl" />
      <Skeleton className="h-20 w-4/5 rounded-2xl" />
      <Skeleton className="h-10 w-2/5 self-end rounded-2xl" />
      <Skeleton className="h-16 w-3/5 rounded-2xl" />
    </div>
  );
}
