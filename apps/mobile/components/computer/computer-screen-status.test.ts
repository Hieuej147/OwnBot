import { Children, isValidElement } from "react";
import { expect, test, vi } from "vitest";
import { Button } from "../shared/button";
import { ComputerScreenStatus } from "./computer-screen-status";

vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View" }));

test("a running computer without a desktop announces the status and offers a button", () => {
  const onOpen = vi.fn();
  const placeholders = (desktopOff: boolean) => Children.toArray(
    ComputerScreenStatus({ desktopOff, busy: false, onOpen }).props.children,
  );
  const off = placeholders(true);
  expect(off[0]).toMatchObject({ props: { accessibilityLiveRegion: "polite", children: "The bot is working without a screen." } });
  const open = off.find((child) => isValidElement<Parameters<typeof Button>[0]>(child) && child.type === Button);
  if (!isValidElement<Parameters<typeof Button>[0]>(open)) throw new Error("Expected an Open screen button");
  const button = Button(open.props);
  expect(button.props).toMatchObject({ accessibilityRole: "button", accessibilityLabel: "Open screen", disabled: false });
  expect(onOpen).not.toHaveBeenCalled();
  button.props.onPress();
  expect(onOpen).toHaveBeenCalledOnce();
  expect(placeholders(false)).toHaveLength(1);
});
