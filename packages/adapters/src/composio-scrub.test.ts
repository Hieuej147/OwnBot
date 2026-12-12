import { describe, expect, test } from "vitest";
import { scrubComposioText } from "./composio-connector.ts";

const KEY = "ak_unit_sentinel_key_value";

describe("scrubComposioText", () => {
  test("drops the key, every URL and the tail of Composio ids", () => {
    const text = `bad key ${KEY} for https://backend.composio.dev/api/v3/link?token=abc and ca_abcdefgh123 ac_zz9999 lt_link_token trs_session_1`;
    const scrubbed = scrubComposioText(text, KEY);
    expect(scrubbed).toBe("bad key [redacted] for [url] and ca_abc… ac_zz9… lt_lin… trs_ses…");
  });

  test("cuts long text to 200 characters, by code point", () => {
    expect(Array.from(scrubComposioText("ệ".repeat(500), KEY))).toHaveLength(200);
  });

  test("an empty key does not blank the text", () => {
    expect(scrubComposioText("plain message", "")).toBe("plain message");
  });
});
