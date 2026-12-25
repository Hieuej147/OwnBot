import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";
import { alerts, mount } from "../components/bots/connectors/test-dom";
import IntegrationCallbackPage from "./integration-callback";

afterEach(() => vi.restoreAllMocks());

const page = (search: string) => createElement(MemoryRouter, { initialEntries: [`/integrations/callback${search}`] }, createElement(IntegrationCallbackPage));

test("a finished connection closes the tab the connect flow opened", async () => {
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  const mounted = await mount(page("?status=connected"));
  try {
    expect(close).toHaveBeenCalledOnce();
    expect(mounted.container.textContent).toContain("You can close this window.");
    expect(alerts(mounted.container)).toEqual([]);
  } finally { mounted.unmount(); }
});

test.each(["?status=failed", "?status=other", ""])("%s says the connection failed and leads back to Connections", async (search) => {
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  const mounted = await mount(page(search));
  try {
    expect(close).not.toHaveBeenCalled();
    expect(alerts(mounted.container).join(" ")).toContain("Could not connect");
    expect(mounted.container.querySelector("a")?.getAttribute("href")).toBe("/settings/connections");
  } finally { mounted.unmount(); }
});
