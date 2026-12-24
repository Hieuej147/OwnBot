import { expect, test, vi } from "vitest";

const alert = vi.hoisted(() => vi.fn());
const open = vi.hoisted(() => vi.fn());
vi.mock("react-native", () => ({ Alert: { alert } }));
vi.mock("./primitives", () => ({ openHttp: open }));

test("a link a page asks to open is offered in a dialog the person sees wherever the page is scrolled", async () => {
  const { askToOpenPageLink } = await import("./page-link");
  askToOpenPageLink("https://example.com/docs");
  expect(alert).toHaveBeenCalledExactlyOnceWith("Open this link?", "https://example.com/docs", [
    { text: "Cancel", style: "cancel" },
    { text: "Open", onPress: expect.any(Function) },
  ]);
  expect(open).not.toHaveBeenCalled();
  alert.mock.calls[0]![2][1].onPress();
  expect(open).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
});
