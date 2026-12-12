import { useId, useRef, useState, type FormEvent } from "react";
import { type CreateSecretBody, CreateSecretBodySchema, type RotateSecretBody, RotateSecretBodySchema, type Secret } from "@ownbot/contracts";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { connectorErrorMessage } from "../../../lib/bots/connector-text";
import { Field } from "../bot-editor";
import { useDraftState } from "../../account/draft-guard";

type SecretFormProps =
  | { secret: null; onCreate: (body: CreateSecretBody) => Promise<void>; onCancel: () => void }
  | { secret: Secret; onRotate: (body: RotateSecretBody) => Promise<void>; onCancel: () => void };

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Create a secret, or replace a secret's value. The value field always starts empty, since the API has
 * no value to give, is never shown as text, and is forgotten once saved. A refusal uses fixed text.
 */
export default function SecretForm(props: SecretFormProps) {
  const id = useId();
  const [name, setName] = useState("");
  // Uncontrolled on purpose: React mirrors a controlled input's value into its `value` attribute, where
  // anything reading the DOM would find it. This way it lives only in the field until it is sent.
  const valueField = useRef<HTMLInputElement>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasValue, setHasValue] = useState(false);
  useDraftState(!!name || hasValue, saving);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const value = valueField.current?.value ?? "";
    const parsed = props.secret ? RotateSecretBodySchema.safeParse({ value }) : CreateSecretBodySchema.safeParse({ name, value });
    if (!parsed.success) {
      setError(sentence(parsed.error.issues[0]?.message ?? "These values cannot be used."));
      return;
    }
    setSaving(true);
    try {
      if (props.secret) await props.onRotate(parsed.data as RotateSecretBody);
      else await props.onCreate(parsed.data as CreateSecretBody);
      if (valueField.current) valueField.current.value = "";
      setName("");
      props.onCancel();
    } catch (error) {
      setError(connectorErrorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-3 rounded-xl border border-border p-3" aria-label={props.secret ? `Replace the value of ${props.secret.name}` : "New secret"}>
      {!props.secret && (
        <Field label="Secret name" htmlFor={`${id}-name`}>
          <Input id={`${id}-name`} value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" required />
        </Field>
      )}
      <Field label={props.secret ? "New value" : "Value"} htmlFor={`${id}-value`}>
        <Input
          id={`${id}-value`}
          ref={valueField}
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          required
          onChange={(event) => setHasValue(event.target.value.length > 0)}
        />
      </Field>
      {props.secret && <p className="text-xs text-muted-foreground">Calls waiting for approval on servers using this secret must be asked again.</p>}
      {error && (
        <p role="alert" className="text-sm font-medium">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={saving}>
          {props.secret ? "Replace value" : "Save secret"}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={saving} onClick={props.onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
