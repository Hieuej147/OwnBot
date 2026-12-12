import { expect, test } from "vitest";
import { HostResponseError } from "../api/json";
import { invitationLink, peopleFailure, usageText } from "./text";

test("the invitation code stays in the part of the link that is not sent to a server", () => {
  const link = new URL(invitationLink("https://host.example", "a b&c"));
  expect(link.origin + link.pathname + link.search).toBe("https://host.example/");
  expect(new URLSearchParams(link.hash.slice(1)).get("invite")).toBe("a b&c");
});

test("plan limits name their period and never pass 100%", () => {
  expect(usageText({ kind: "primary", usedPercent: 41.6, durationMinutes: 300, observedAt: 1 })).toBe("5-hour limit: 42% used");
  expect(usageText({ kind: "secondary", usedPercent: 120, durationMinutes: 10_080, observedAt: 1 })).toBe("7-day limit: 100% used");
  expect(usageText({ kind: "primary", usedPercent: 0, observedAt: 1 })).toBe("Plan limit: 0% used");
});

test("a refused change to a person says why", () => {
  expect(peopleFailure(new HostResponseError(409, "self"))).toMatch(/own access/);
  expect(peopleFailure(new HostResponseError(500))).toMatch(/could not be saved/);
});
