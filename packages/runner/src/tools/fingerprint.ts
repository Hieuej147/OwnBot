import { createHash } from "node:crypto";
import { canonicalJson } from "@ownbot/core";

/**
 * The fingerprint of a tool call's arguments in external_effects: sha256 hex of
 * their canonical JSON, so key order and spacing do not matter. Null when the text is not JSON.
 */
export function argumentsFingerprint(argumentsText: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(argumentsText);
  } catch {
    return null;
  }
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
