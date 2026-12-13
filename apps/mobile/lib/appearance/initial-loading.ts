/** True while there is nothing to show yet, including a retry after a first load that failed. */
export function showInitialLoading({ isPending, hasContent = false, refreshing = false }: {
  isPending: boolean; hasContent?: boolean; refreshing?: boolean;
}) {
  return isPending && !hasContent && !refreshing;
}
