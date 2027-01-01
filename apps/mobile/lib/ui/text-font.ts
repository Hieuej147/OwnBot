/**
 * MIUI swaps Android's system font for its own, and bold text drawn in it is wider than React Native measured,
 * so the last words of a heading or button label are cut off. Text that picks no font family uses Roboto,
 * which every Android build ships and which draws at the width React Native measures.
 */
export const ANDROID_TEXT_FONT = { fontFamily: "Roboto" } as const;

// Tailwind's font family utilities, with any variant prefix. Weight utilities such as font-semibold do not match.
const FONT_FAMILY_CLASS = /(?:^|\s)(?:[\w-]+:)*font-(?:sans|serif|mono|\[)/;

function styleHasFontFamily(style: unknown): boolean {
  if (Array.isArray(style)) return style.some(styleHasFontFamily);
  return typeof style === "object" && style !== null && "fontFamily" in style && style.fontFamily !== undefined;
}

/** Whether a text's class names or style already choose its font family. */
export function choosesFontFamily(className: string | undefined, style: unknown): boolean {
  return (className !== undefined && FONT_FAMILY_CLASS.test(className)) || styleHasFontFamily(style);
}
