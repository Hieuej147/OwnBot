import { expect, test } from "vitest";
import { ApiError } from "../../api/client";
import { channelErrorText } from "./channel-errors";

test("a group error reads the server's code; no answer at all says the server was not reached", () => {
  expect(channelErrorText(new ApiError("x", 409, { error: "not_channel_member" }))).toBe("That bot is not a member of this group.");
  expect(channelErrorText(new ApiError("x", 503, null))).toBe("The server answered 503. Try again.");
  expect(channelErrorText(new TypeError("Failed to fetch"))).toBe("Could not reach the server. Try again.");
});
