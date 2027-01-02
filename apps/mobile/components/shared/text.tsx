import { createContext, use, type ComponentPropsWithRef } from "react";
import { Platform, Text as NativeText, TextInput as NativeTextInput } from "react-native";
import { ANDROID_TEXT_FONT, choosesFontFamily } from "../../lib/ui/text-font";

// Nested text inherits its font from the outer text, so only the outermost text sets the default.
const InsideText = createContext(false);

function withTextFont<Style>(className: string | undefined, style: Style) {
  return Platform.OS === "android" && !choosesFontFamily(className, style) ? [ANDROID_TEXT_FONT, style] : style;
}

/** The app's text. Application code uses it, not React Native's Text, so every label gets the Android font. */
export function Text(props: ComponentPropsWithRef<typeof NativeText>) {
  if (use(InsideText)) return <NativeText {...props} />;
  return <InsideText value><NativeText {...props} style={withTextFont(props.className, props.style)} /></InsideText>;
}

/** The app's text field, with the same Android font as its text. */
export function TextInput(props: ComponentPropsWithRef<typeof NativeTextInput>) {
  return <NativeTextInput {...props} style={withTextFont(props.className, props.style)} />;
}
