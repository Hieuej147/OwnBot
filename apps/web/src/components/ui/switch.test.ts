import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Switch } from "./switch";

test("the hidden checkbox covers the whole switch in every engine", () => {
  const markup = renderToStaticMarkup(createElement(Switch, { checked: false, label: "Sample", onChange: () => {} }));
  const input = /<input[^>]*class="([^"]*)"/.exec(markup)?.[1]?.split(" ") ?? [];
  // A checkbox keeps its intrinsic size when only its insets are set. Chromium stretches it anyway, but WebKit,
  // which the desktop app uses, leaves a small target in the corner, so the size must be explicit.
  expect(input).toEqual(expect.arrayContaining(["size-full", "m-0", "appearance-none"]));
});
