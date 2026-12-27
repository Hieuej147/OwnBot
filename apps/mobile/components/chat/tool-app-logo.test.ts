import { createElement } from "react";
import { expect, test, vi } from "vitest";
import { ToolAppLogo } from "./tool-app-logo";

const state = vi.hoisted(() => ({ failed: undefined as string | undefined }));
vi.mock("react", async (load) => ({
  ...await load<typeof import("react")>(),
  useState: () => [state.failed, (uri: string) => { state.failed = uri; }],
}));
vi.mock("react-native", () => ({ Image: "Image" }));

test("shows a decorative app logo and falls back to the plug when unavailable", () => {
  const plug = createElement("Plug");
  const uri = "https://example.test/logo.png";
  state.failed = undefined;
  expect(ToolAppLogo({ uri: null, fallback: plug })).toBe(plug);
  const image = ToolAppLogo({ uri, fallback: plug });
  expect(image).toMatchObject({ type: "Image", props: { source: { uri }, accessible: false, resizeMode: "contain" } });
  image.props.onError();
  expect(ToolAppLogo({ uri, fallback: plug })).toBe(plug);
  expect(ToolAppLogo({ uri: "https://example.test/new.png", fallback: plug }).type).toBe("Image");
});
