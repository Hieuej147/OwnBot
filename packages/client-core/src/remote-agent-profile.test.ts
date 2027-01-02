import { BOT_NAME_MAX_LENGTH } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { remoteAgentProfile } from "./remote-agent-profile.ts";

test("a reported name and description become the new bot's", () => {
  expect(remoteAgentProfile("https://agent.example/ledger", { name: "Ledger Agent", description: "Tracks expenses.", version: "1.0" }))
    .toEqual({ name: "Ledger Agent", description: "Tracks expenses.", reported: true });
});

test("without a reported name the endpoint host names the bot", () => {
  expect(remoteAgentProfile(" https://Agent.Example:8443/v1/ ", undefined)).toEqual({ name: "Agent at agent.example", description: "", reported: false });
  expect(remoteAgentProfile("http://[::1]:8000/", { description: "Local." })).toEqual({ name: "Agent at [::1]", description: "Local.", reported: false });
  expect(remoteAgentProfile("not a url", undefined).name).toBe("External agent");
});

test("a long host is cut to the bot name limit", () => {
  const host = `${"a".repeat(60)}.${"b".repeat(60)}.example`;
  const { name } = remoteAgentProfile(`https://${host}/`, undefined);
  expect(name.length).toBe(BOT_NAME_MAX_LENGTH);
  expect(name.startsWith("Agent at aaa")).toBe(true);
});
