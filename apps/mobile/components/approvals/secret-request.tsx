import type { SecretRequestCard as Request } from "@ownbot/contracts";
import { useEffect, useRef, useState } from "react";
import { Text, View, type TextInputInstance } from "react-native";
import { queryKeys } from "@ownbot/client-core";
import { useQueryClient } from "@tanstack/react-query";
import { foregroundRequest } from "../../lib/api/host";
import { useTheme } from "../../lib/appearance/theme";
import { answerSecret, AnswerError } from "../../lib/approvals/api";
import { createSecretDraft } from "../../lib/approvals/secret-draft";
import { useSession } from "../../lib/session/session";
import { Button } from "../shared/button";
import { answerActions, AnswerInput, Card } from "./answer-cards";

export function SecretRequest({ item }: { item: Request }) {
  const theme = useTheme();
  const { origin, request, foreground } = useSession();
  const queryClient = useQueryClient();
  const secure = origin.startsWith("https://");
  const input = useRef<TextInputInstance>(null);
  const draftRef = useRef<ReturnType<typeof createSecretDraft> | undefined>(undefined);
  const draft = draftRef.current ??= createSecretDraft();
  const sending = useRef(false);
  const answered = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    function clear() {
      draft.clear();
      input.current?.clear();
    }
    if (!foreground || foreground.aborted) clear();
    else foreground.addEventListener("abort", clear, { once: true });
    return () => { foreground?.removeEventListener("abort", clear); clear(); };
  }, [draft, foreground]);

  async function submit(skip: boolean) {
    if (sending.current || answered.current || !foreground || foreground.aborted) return;
    const body = draft.take(skip, () => input.current?.clear());
    if (!body || (!skip && !secure)) {
      setError("Enter a valid API key.");
      return;
    }
    sending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await answerSecret(foregroundRequest(request, foreground), item.id, body);
      answered.current = true;
      queryClient.setQueryData<Request[]>(queryKeys.vaultRequests, (old) => old?.filter(({ id }) => id !== item.id));
    } catch (cause) {
      if (!foreground.aborted) setError(cause instanceof AnswerError ? cause.message : "Could not save the answer. Check the key and try again.");
    } finally {
      sending.current = false;
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: queryKeys.vaultRequests });
    }
  }

  const disabled = busy || answered.current || !foreground || foreground.aborted;
  return <Card title={`${item.botName} requests ${item.replacing ? `a replacement for ${item.label}` : item.label}`} testID="secret-card">
    <Text style={{ color: theme.text }}>The key will authenticate API requests to {item.origin}.</Text>
    <AnswerInput ref={input} accessibilityLabel="API key" placeholder="API key" testID="secret-input"
      secureTextEntry editable={!disabled && secure} autoCapitalize="none" autoCorrect={false} spellCheck={false}
      autoComplete="off" importantForAutofill="no" maxLength={4096} onChangeText={(value) => {
        if (!sending.current && !answered.current && foreground && !foreground.aborted) draft.write(value);
      }} />
    {!secure && <Text accessibilityRole="alert" style={{ color: theme.error }}>Connect to OwnBot over HTTPS to save the key.</Text>}
    {error && <Text accessibilityRole="alert" style={{ color: theme.error }}>{error}</Text>}
    <View style={answerActions}>
      <Button label="Skip" secondary disabled={disabled} onPress={() => { void submit(true); }} />
      <Button label="Save" disabled={disabled || !secure} onPress={() => { void submit(false); }} />
    </View>
  </Card>;
}
