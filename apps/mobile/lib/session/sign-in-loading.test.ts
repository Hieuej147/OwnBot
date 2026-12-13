import { expect, test } from "vitest";
import { signInLoading } from "./sign-in-loading";

const idle = { manual: false, working: false, pending: false, busy: false, failed: false };

test("shows idle, waiting, and finishing poses across browser sign-in", () => {
  expect(signInLoading(idle)).toEqual({ motion: "idle" });
  expect(signInLoading({ ...idle, busy: true })).toMatchObject({ motion: "waiting", announcement: "Signing in" });
  expect(signInLoading({ ...idle, pending: true })).toEqual({ motion: "waiting", label: "Approve this device in your browser to continue." });
  expect(signInLoading({ ...idle, pending: true, busy: true })).toEqual({ motion: "done", label: "Finishing sign-in…", announcement: "Signing in" });
});

test("lets sign-in errors and the manual key flow take precedence over browser waiting", () => {
  expect(signInLoading({ ...idle, pending: true, failed: true })).toEqual({ motion: "failed" });
  expect(signInLoading({ ...idle, manual: true, pending: true })).toEqual({ motion: "idle" });
  expect(signInLoading({ ...idle, manual: true, working: true })).toEqual({ motion: "done", announcement: "Signing in" });
});
