import { IconCheck } from "@tabler/icons-react";
import { useState, type FormEvent } from "react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { type AvatarMotionId } from "../lib/avatar/avatar-motion";
import type { DesktopBridge } from "./bridge";

export const errorMessage = (error: unknown) =>
  typeof error === "string" ? error : "OwnBot could not complete the request.";

function validAddress(value: string): boolean {
  const match = /^(https?):\/\/([^/\\?#@%\s\u0000-\u001f\u007f]+)\/?$/i.exec(value);
  if (!match) return false;
  try {
    const { protocol, hostname } = new URL(value);
    if (!hostname) return false;
    return protocol === "https:" ||
      /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d*)?$/i.test(match[2]!);
  } catch {
    return false;
  }
}

export function ServerForm({ bridge, setMotion }: {
  bridge: DesktopBridge; setMotion: (motion: AvatarMotionId) => void;
}) {
  const [address, setAddress] = useState("");
  const [checked, setChecked] = useState(false);
  const [pending, setPending] = useState<"check" | "save">();
  const [error, setError] = useState("");

  async function connect(action: "check" | "save") {
    if (pending) return;
    const value = address.trim();
    if (!validAddress(value)) {
      setError("Enter an HTTPS server address or a local HTTP development address.");
      setMotion("failed");
      return;
    }

    setPending(action);
    setError("");
    setMotion("thinking");
    try {
      if (action === "check") {
        setAddress(await bridge.checkServer(value));
        setChecked(true);
        setMotion("idle");
      } else {
        await bridge.saveServer(value);
      }
    } catch (failure) {
      setChecked(false);
      setError(errorMessage(failure));
      setMotion("failed");
    } finally {
      setPending(undefined);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void connect(checked ? "save" : "check");
  }

  return (
    <form className="space-y-3" noValidate onSubmit={submit}>
      <div className="space-y-1.5">
        <label className="block text-sm font-medium" htmlFor="server-address">Server address</label>
        <div className="desktop-field relative rounded-lg" data-invalid={Boolean(error)}>
          <Input id="server-address" inputMode="url" autoComplete="url" spellCheck={false}
            placeholder="https://ownbot.example.com" value={address}
            aria-invalid={Boolean(error)} aria-describedby="connection-result" disabled={Boolean(pending)}
            onChange={(event) => {
              setAddress(event.target.value);
              setChecked(false);
              setError("");
              setMotion("idle");
            }} />
        </div>
        <div id="connection-result" className="text-sm">
          {error && <p className="text-destructive" role="alert">{error}</p>}
          {checked && !error && <p className="flex items-center gap-1.5 text-muted-foreground animate-in fade-in duration-200" role="status">
            <IconCheck aria-hidden="true" className="desktop-check size-4 text-primary" />
            OwnBot is reachable.
          </p>}
        </div>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type={checked ? "button" : "submit"} variant={checked ? "outline" : "default"} disabled={Boolean(pending)}
          aria-busy={pending === "check"} onClick={checked ? () => void connect("check") : undefined}>
          {pending === "check" ? "Checking connection…" : "Check connection"}
        </Button>
        <Button type="submit" disabled={!checked || Boolean(pending)} aria-busy={pending === "save"}>
          {pending === "save" ? "Saving…" : "Continue"}
        </Button>
      </div>
    </form>
  );
}
