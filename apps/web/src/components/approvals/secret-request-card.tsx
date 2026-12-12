import { useRef, useState } from "react";
import { ApiKeyValueSchema, type AnswerSecretBody, type SecretRequestCard as Request } from "@ownbot/contracts";
import { Button } from "../ui/button";
import { promptCardClass } from "./question-card";

export function SecretRequestCard({ request, answer }: {
  request: Request;
  answer(id: string, body: AnswerSecretBody): Promise<void>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const secure = window.isSecureContext;

  async function submit(skip: boolean) {
    if (!input.current || sending.current) return;
    const value = input.current.value;
    input.current.value = "";
    if (!skip && (!secure || !ApiKeyValueSchema.safeParse(value).success)) {
      setFailed(true);
      return;
    }
    sending.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await answer(request.id, skip ? { skipped: true } : { value });
    } catch {
      setFailed(true);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return <section className={promptCardClass} aria-label={`API key request from ${request.botName}`}>
    <h3 className="break-words font-semibold">{request.botName} requests {request.replacing ? `a replacement for ${request.label}` : request.label}</h3>
    <p className="break-words">The key will authenticate API requests to <strong>{request.origin}</strong>.</p>
    <form className="flex flex-col gap-3" autoComplete="off" onSubmit={(event) => { event.preventDefault(); void submit(false); }}>
      <label className="flex flex-col gap-1">API key
        <input ref={input} type="password" autoComplete="off" spellCheck={false} maxLength={4096}
          disabled={busy || !secure} className="h-9 rounded-md border bg-background px-2" required />
      </label>
      {!secure && <p role="alert">Open OwnBot over HTTPS to save the key.</p>}
      {failed && <p role="alert">The answer could not be saved. Check the key and try again.</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void submit(true)}>Skip</Button>
        <Button type="submit" size="sm" disabled={busy || !secure}>Save</Button>
      </div>
    </form>
  </section>;
}
