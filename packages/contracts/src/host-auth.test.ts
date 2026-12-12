import { expect, test } from "vitest";
import { isHostManager, mayManageHostRole, USER_ROLES } from "./auth.ts";

test("host owners and admins can administer the host", () => {
  expect(USER_ROLES.filter(isHostManager)).toEqual(["owner", "admin"]);
});

test.each([
  ["owner", ["admin", "member"]],
  ["admin", ["admin", "member"]],
  ["member", []],
] as const)("%s can manage the appropriate roles", (actor, allowed) => {
  expect(USER_ROLES.filter((target) => mayManageHostRole(actor, target))).toEqual(allowed);
});
