import { useFocusEffect, useRouter } from "expo-router";
import { useCallback } from "react";
import { Alert, BackHandler } from "react-native";

/** Goes back, and asks first while the screen holds unsaved changes. Also covers Android's Back. */
export function useLeave(unsaved: boolean) {
  const router = useRouter();
  const leave = useCallback(() => {
    if (!unsaved) { router.back(); return; }
    Alert.alert("Discard changes?", "Your changes are not saved.", [
      { text: "Keep editing", style: "cancel" }, { text: "Discard", style: "destructive", onPress: () => router.back() },
    ]);
  }, [router, unsaved]);
  useFocusEffect(useCallback(() => {
    if (!unsaved) return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => { leave(); return true; });
    return () => back.remove();
  }, [leave, unsaved]));
  return leave;
}
