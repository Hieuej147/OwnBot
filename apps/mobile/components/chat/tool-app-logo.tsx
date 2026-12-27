import { useState, type ReactElement } from "react";
import { Image } from "react-native";

export function ToolAppLogo({ uri, fallback }: { uri: string | null; fallback: ReactElement }) {
  const [failed, setFailed] = useState<string>();
  if (!uri || failed === uri) return fallback;
  return <Image source={{ uri }} accessible={false} resizeMode="contain" className="size-4 shrink-0"
    onError={() => setFailed(uri)} />;
}
