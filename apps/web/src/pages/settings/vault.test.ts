import type { VaultApiKey } from "@ownbot/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ApiKeyForm } from "./vault";

const key = { id: "30000000-0000-4000-8000-000000000001", name: "Sample key", botIds: [] } as unknown as VaultApiKey;
const bots = [{ id: "30000000-0000-4000-8000-000000000002", name: "Sample bot" }];

test.each([["replacing a value", undefined], ["choosing bots", bots]])("the Save button submits the form when %s", (_, choices) => {
  const rendered = renderToStaticMarkup(createElement(ApiKeyForm, { item: key, bots: choices, close() {}, saved: async () => {} }));
  expect(rendered).toMatch(/<button type="submit"[^>]*>Save<\/button>/);
});
