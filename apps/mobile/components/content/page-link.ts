import { Alert } from "react-native";
import { openHttp } from "./primitives";

// A bar above the page can sit out of view when the page is taller than the screen.
export function askToOpenPageLink(url: string) {
  Alert.alert("Open this link?", url, [
    { text: "Cancel", style: "cancel" },
    { text: "Open", onPress: () => openHttp(url) },
  ]);
}
