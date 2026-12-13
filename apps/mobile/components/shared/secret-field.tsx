import { useRef, useState } from "react";
import { View, type TextInputInstance } from "react-native";
import { useSession } from "../../lib/session/session";
import { Button } from "./button";
import { TextField } from "./form";

/** One secret value. It leaves the screen as soon as it is sent and is never shown again. */
export function SecretField({ label, action, busy, testID, onSave }: { label: string; action: string; busy: boolean; testID?: string; onSave: (value: string) => void }) {
  const secure = useSession().origin.startsWith("https://");
  const input = useRef<TextInputInstance>(null);
  const value = useRef("");
  const [empty, setEmpty] = useState(true);
  function save() {
    const typed = value.current.trim();
    value.current = "";
    input.current?.clear();
    setEmpty(true);
    if (typed) onSave(typed);
  }
  return <View className="gap-2">
    <TextField ref={input} label={label} testID={testID} secureTextEntry editable={!busy && secure} autoCapitalize="none" autoCorrect={false} spellCheck={false}
      autoComplete="off" importantForAutofill="no" maxLength={4096} onChangeText={(text) => { value.current = text; setEmpty(!text.trim()); }}
      error={secure ? undefined : "Connect to OwnBot over HTTPS to send a secret."} />
    <Button label={action} disabled={busy || !secure || empty} onPress={save} />
  </View>;
}
