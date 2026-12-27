import { expect, test } from "vitest";
import { mappedToolIcon } from "../../../client-core/src/tool-line.ts";
import { FETCH_URL_TOOL, WEB_SEARCH_TOOL } from "@ownbot/contracts";
import { createCatalogTools } from "./catalog.ts";
import { createToolRegistry, htmlRender, uiClose, uiShow, uiUpdate } from "./registry.ts";

test("every registered OwnBot tool has an explicit transcript icon", () => {
  type Options = NonNullable<Parameters<typeof createToolRegistry>[0]>;
  const sandbox = { providerKind: "docker" } as NonNullable<Options["sandbox"]>;
  // Registry construction needs these services to be present. No tool is executed.
  const registry = createToolRegistry({
    sandbox,
    schedules: {} as NonNullable<Options["schedules"]>,
    secretsKey: "fixture",
    attachments: { sandbox, store: {}, maxBytes: 1024 } as NonNullable<Options["attachments"]>,
    semanticMemory: { db: {}, embedder: { host: "example.test" } } as NonNullable<Options["semanticMemory"]>,
  });
  const catalog = createCatalogTools(registry);
  const names = [
    ...registry, ...catalog.browse, catalog.execute, htmlRender, uiShow, uiUpdate, uiClose,
  ].map(({ name }) => name).concat(FETCH_URL_TOOL, WEB_SEARCH_TOOL);
  expect(names.filter((name) => mappedToolIcon(name) === undefined)).toEqual([]);
});
