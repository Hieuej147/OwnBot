import { Children } from "react";
import { expect, test, vi } from "vitest";
import { TaskWaitingStatus } from "./task-waiting-status";

vi.mock("react-native", () => ({ Text: "Text", View: "View" }));

const waiting = "Waiting until 3:45 PM";
const note = "The bot will check the results again. It will send an update when the review is finished.";

test("compact waiting status keeps Needs input visible and caps the waiting time and note", () => {
  const children = Children.toArray(TaskWaitingStatus({ status: "needs_input", waiting, note, compact: true }).props.children);

  expect(children).toMatchObject([
    { props: { children: "Needs input" } },
    { props: { children: waiting, numberOfLines: 1, ellipsizeMode: "tail" } },
    { props: { children: note, numberOfLines: 1, ellipsizeMode: "tail" } },
  ]);
});

test("full waiting status lets the waiting time and note wrap", () => {
  const children = Children.toArray(TaskWaitingStatus({ status: "working", waiting, note }).props.children);

  expect(children).toMatchObject([
    { props: { children: waiting, numberOfLines: undefined } },
    { props: { children: note, numberOfLines: undefined } },
  ]);
});
