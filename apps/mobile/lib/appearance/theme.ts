import { useColorScheme } from "react-native";

// OwnBot web's neutral background, foreground, card, muted, border and primary tokens.
const light = {
  background: "#fafafa", text: "#0a0a0a", card: "#ffffff", muted: "#f2f2f2",
  secondary: "#636363", border: "#e5e5e5", primary: "#171717", onPrimary: "#fafafa",
  error: "#b91c1c",
};
const dark: typeof light = {
  background: "#0a0a0a", text: "#fafafa", card: "#171717", muted: "#262626",
  secondary: "#a1a1a1", border: "#303030", primary: "#e5e5e5", onPrimary: "#171717",
  error: "#fb7185",
};

export function useTheme() {
  return useColorScheme() === "dark" ? dark : light;
}
