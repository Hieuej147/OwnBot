import { useState, type FormEvent } from "react";
import { PROVIDER_NAMES, SHARED_PROVIDER_ACCESS, type ProviderCommand, type ProviderSetting } from "@ownbot/contracts";
import { isConnected, providerStatus } from "@ownbot/client-core";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsGroup, SettingsRow } from "../ui/settings-rows";

type ConnectionProps = {
  setting: ProviderSetting;
  pending: boolean;
  onCommand: (command: ProviderCommand) => void;
};

export function ProviderConnection({ setting, pending, onCommand }: ConnectionProps) {
  const { id, status, login } = setting;
  const name = PROVIDER_NAMES[id];
  const connecting = status === "connecting";
  const connected = isConnected(setting);
  const canConnect = status === "signed_out" || (status === "ready" && setting.signInOptional && !connected);
  const [code, setCode] = useState("");

  function submitCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !code.trim()) return;
    onCommand({ action: "answer", code: code.trim() });
    setCode("");
  }

  return (
    <SettingsGroup title="Account">
      <SettingsRow label={connected && status === "ready" ? "Signed in" : providerStatus(setting)} control={
        (connected || connecting) ? (
          <Button size="sm" variant="outline" disabled={pending} onClick={() => onCommand({ action: "disconnect" })}>
            {connecting ? "Cancel sign-in" : "Disconnect"}
          </Button>
        ) : canConnect ? (
          <Button size="sm" disabled={pending} onClick={() => onCommand({ action: "connect" })}>Connect account</Button>
        ) : null
      }>
        {connecting && !login && <p role="status" className="text-sm text-muted-foreground">Waiting for sign-in instructions…</p>}
        {login && (
          <div className="space-y-2 pt-2 text-sm">
            <a href={login.url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">Open {name} sign-in</a>
            {login.kind === "device" && <p>Device code <code className="rounded bg-muted px-1.5 py-0.5">{login.code}</code></p>}
            {login.kind === "url" && login.acceptsCode && (
              <form onSubmit={submitCode} className="flex flex-wrap items-center gap-2">
                <Input type="password" aria-label={`${name} sign-in code`} placeholder="Sign-in code" autoComplete="off"
                  value={code} maxLength={2048} onChange={(event) => setCode(event.target.value)} className="w-60" />
                <Button type="submit" size="sm" disabled={pending || !code.trim()}>Submit code</Button>
              </form>
            )}
          </div>
        )}
      </SettingsRow>
    </SettingsGroup>
  );
}

export function ProviderApiKey({ setting, pending, onCommand }: ConnectionProps) {
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState("");
  const name = PROVIDER_NAMES[setting.id];
  const shared = SHARED_PROVIDER_ACCESS[setting.id];

  function close() {
    setEditing(false);
    setKey("");
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !key.trim()) return;
    onCommand({ action: "key", key: key.trim() });
    close();
  }

  return (
    <SettingsGroup title="API key">
      <SettingsRow label={shared ? `Use a ${shared.key} for Team access` : setting.signInOptional ? "Optional for free models" : "Sign in with an API key"} control={
        <Button size="sm" variant="outline" aria-expanded={editing} aria-controls={editing ? "provider-key-form" : undefined}
          disabled={pending} onClick={editing ? close : () => setEditing(true)}>
          {editing ? "Cancel" : "Use API key"}
        </Button>
      }>
        {editing && (
          <form id="provider-key-form" onSubmit={submit} className="flex flex-wrap items-center gap-2 pt-2">
            <Input type="password" aria-label={`${name} API key`} placeholder={setting.id === "copilot" ? "OPENAI_API_KEY=value" : setting.id === "pi" ? "NAME=value" : "API key"} autoComplete="off" maxLength={4096}
              value={key} onChange={(event) => setKey(event.target.value)} className="w-60" />
            <Button type="submit" size="sm" disabled={pending || !key.trim()}>Save API key</Button>
          </form>
        )}
      </SettingsRow>
    </SettingsGroup>
  );
}
