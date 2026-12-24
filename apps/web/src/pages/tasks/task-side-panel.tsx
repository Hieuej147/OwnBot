import { useCallback } from "react";
import type { TaskDetail } from "@ownbot/contracts";
import { FileTabsPanel, useFileTabs } from "../../components/files/file-tabs-panel";
import { TaskDetails } from "./task-details";

/** The task's side panel state: opening a file shows the panel on that file. */
export function useTaskSidePanel(setOpen: (open: boolean) => void) {
  return useFileTabs(useCallback(() => setOpen(true), [setOpen]));
}

/** The task's details and the files opened from the task, as tabs. */
export function TaskSidePanel({ detail, panel, wide, onClose }: {
  detail: TaskDetail;
  panel: ReturnType<typeof useTaskSidePanel>;
  wide: boolean;
  onClose(): void;
}) {
  return <FileTabsPanel tabs={panel} label="Task details" wide={wide} onClose={onClose}
    home={{ label: "Task details", content: <TaskDetails {...detail} /> }} />;
}
