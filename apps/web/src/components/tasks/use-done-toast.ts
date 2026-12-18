import { useToastManager } from "../ui/toast";

/** Confirms a task was marked as done and offers to reopen it. */
export function useDoneToast() {
  const toast = useToastManager();
  return (reopen: () => void) => {
    const id = toast.add({
      title: "Task marked as done", type: "success",
      actionProps: { children: "Undo", onClick: () => {
        toast.close(id);
        reopen();
      } },
    });
  };
}
