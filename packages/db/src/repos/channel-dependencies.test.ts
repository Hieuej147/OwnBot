import { expect, test } from "vitest";
import { validAssignmentDependencies } from "./channel-dependencies.ts";

test("assignments allow another branch's tasks but reject cycles and missing or foreign tasks", () => {
  const tree = [
    { id: "root", parentTaskId: null, dependsOn: [] },
    { id: "first", parentTaskId: "root", dependsOn: [] },
    { id: "second", parentTaskId: "root", dependsOn: [] },
    { id: "second-part", parentTaskId: "second", dependsOn: [] },
    { id: "third", parentTaskId: "root", dependsOn: ["second"] },
    { id: "third-part", parentTaskId: "third", dependsOn: ["first"] },
    { id: "continuation", parentTaskId: "first", dependsOn: [] },
  ];
  expect(validAssignmentDependencies(tree, "first", "continuation", ["second-part", "second"])).toBe(true);
  expect(validAssignmentDependencies(tree, "first", "first", ["other-root"])).toBe(false);
  expect(validAssignmentDependencies(tree, "first", "first", ["first"])).toBe(false);
  expect(validAssignmentDependencies(tree, "first", "continuation", ["continuation"])).toBe(false);
  expect(validAssignmentDependencies(tree, "first", "first", ["root"])).toBe(false);
  expect(validAssignmentDependencies(tree, "first", "first", ["third"])).toBe(false);
});
