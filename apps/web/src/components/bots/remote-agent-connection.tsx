import { useState } from "react";
import type { RemoteAgentIdentity, RemoteAgentTestResult } from "@ownbot/contracts";
import { testRemoteAgent } from "../../lib/bots/remote-agent";
import { endpointUrlReason } from "../../lib/bots/bot-runtime";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

/** Fixed words per failure (contracts REMOTE_AGENT_TEST_FAILURES); nothing the agent sent but event names is shown. */
const TEST_FAILURES: ReadonlyMap<string, string> = new Map([
  ["timeout", "The agent did not answer in time. It may be starting up, or this server cannot reach the address."],
  ["unreachable", "This server could not reach that address."],
  ["unauthorized", "The agent refused the request. Check the key and the header it is sent on."],
  ["http_error", "The agent did not answer with a stream of AG-UI events. Check that the URL is the agent's AG-UI path."],
  ["not_agui", "That address answered, but not with AG-UI events. Check that the URL is the agent's AG-UI path."],
  ["broken", "The agent started answering and the connection broke."],
  ["secret_unavailable", "The saved key could not be read on this server."],
]);

function testResultText(result: RemoteAgentTestResult): string {
  if (result.ok) return `It answered: ${result.events.join(", ")}`;
  const words = TEST_FAILURES.get(result.reason) ?? endpointUrlReason(result.reason) ?? "The test failed.";
  return result.status && result.reason === "http_error" ? `${words} (HTTP ${result.status})` : words;
}

interface RemoteAgentConnectionProps {
  id: string;
  endpointUrl: string;
  /** The saved bot, whose stored key a test may use; null while creating. */
  botId: string | null;
  /** A key is saved and kept (not removed in this form). */
  keySaved: boolean;
  header: string;
  keyValue: string;
  disabled: boolean;
  onHeaderChange(header: string): void;
  onKeyChange(value: string): void;
  onRemoveKey(): void;
  /** A passing test, with the address and key it was run with. */
  onPassed?: ((tested: RemoteAgentTested) => void) | undefined;
}

export interface RemoteAgentTested {
  endpointUrl: string;
  header: string;
  keyValue: string;
  identity: RemoteAgentIdentity | undefined;
}

/**
 * The key a remote agent needs and the Test button, as OpenBot's create dialog asks for them. A
 * typed key is stored as one of the owner's secrets when the bot is saved, never in the bot row.
 */
export default function RemoteAgentConnection(props: RemoteAgentConnectionProps) {
  const { id, endpointUrl, botId, keySaved, header, keyValue, disabled } = props;
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  async function test() {
    setTesting(true);
    setResult(null);
    try {
      const typed = keyValue.trim() !== "" && header.trim() !== "";
      const tested = { endpointUrl: endpointUrl.trim(), header, keyValue };
      const answer = await testRemoteAgent({
        endpointUrl: tested.endpointUrl,
        ...(typed ? { credential: { header: header.trim(), value: keyValue } } : {}),
        ...(!typed && keySaved && botId ? { botId } : {}),
      });
      if (answer.ok) props.onPassed?.({ ...tested, identity: answer.identity });
      setResult({ ok: answer.ok, text: testResultText(answer) });
    } catch {
      setResult({ ok: false, text: "The test could not run. Check the URL and the header name." });
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="grid gap-3 rounded-lg border border-border p-3">
      <div className="grid gap-1.5">
        <label htmlFor={`${id}-key-header`} className="text-sm font-medium">Key header</label>
        <Input id={`${id}-key-header`} value={header} disabled={disabled} autoComplete="off" spellCheck={false}
          onChange={(event) => props.onHeaderChange(event.target.value)} placeholder="Authorization" />
      </div>
      <div className="grid gap-1.5">
        <label htmlFor={`${id}-key-value`} className="text-sm font-medium">Key</label>
        <Input id={`${id}-key-value`} type="password" value={keyValue} disabled={disabled} autoComplete="new-password" spellCheck={false}
          onChange={(event) => props.onKeyChange(event.target.value)}
          placeholder={keySaved ? "Saved. Type a new key to replace it." : "Token"} aria-describedby={`${id}-key-note`} />
        <p id={`${id}-key-note`} className="text-xs text-muted-foreground">
          Optional. Saved encrypted as one of your secrets and sent only to this agent&apos;s address. Leave empty for an agent without a key.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={disabled || testing || endpointUrl.trim() === ""} onClick={() => void test()}>
          {testing ? "Testing…" : "Test"}
        </Button>
        {keySaved && (
          <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={props.onRemoveKey}>Remove saved key</Button>
        )}
      </div>
      {result && (
        <p role={result.ok ? "status" : "alert"} className={result.ok ? "text-sm text-muted-foreground" : "text-sm font-medium text-destructive"}>
          {result.text}
        </p>
      )}
    </div>
  );
}
