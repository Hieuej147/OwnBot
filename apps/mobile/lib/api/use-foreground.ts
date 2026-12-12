import { useEffect, useState } from "react";
import { AppState } from "react-native";

export function useForeground(): AbortSignal | undefined {
  const [signal, setSignal] = useState<AbortSignal>();
  useEffect(() => {
    let scope: AbortController | undefined;
    function update(state: string | null | undefined) {
      if (state === "active") {
        scope ??= new AbortController();
      } else {
        scope?.abort();
        scope = undefined;
      }
      setSignal(scope?.signal);
    }
    const subscription = AppState.addEventListener("change", update);
    update(AppState.currentState);
    return () => {
      subscription.remove();
      scope?.abort();
    };
  }, []);
  return signal;
}
